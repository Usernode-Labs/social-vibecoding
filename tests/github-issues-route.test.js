// Regression test for GET /api/apps/:slug/github-issues (#210 follow-up).
//
// The staging-mocks refactor in the Dev card-list redesign moved
// `const wantRefresh` inside the github-enabled else-branch while the
// response builder at the bottom of the handler still referenced it —
// a ReferenceError on EVERY request, so the route 500'd and the Dev
// view rendered zero open issues. This exercises the route end-to-end
// (express + mocked pool + an in-memory request store) on both the plain and
// ?refresh=1 paths so a scoping break like that fails loudly again.
//
// Run with: node --test tests/github-issues-route.test.js

const { test } = require('node:test');
const assert = require('node:assert');

// Override collaborators BEFORE requiring the route module: issues.js
// destructures getPool / countWeeklyAllowanceUsed at require time.
// The pool delegates to a swappable handler so individual tests can
// answer specific SQL shapes (default: empty result for everything).
const poolMod = require('../src/db/pool');
let poolQueryHandler = async () => ({ rows: [] });
poolMod.getPool = () => ({ query: (sql, params) => poolQueryHandler(sql, params) });

const kudos = require('../src/routes/kudos');
kudos.countWeeklyAllowanceUsed = async () => 0;

const github = require('../src/services/github');
github.isEnabled = () => true; // production-shaped: App credentials configured

const appAccess = require('../src/services/app-access');
appAccess.getAppForUser = async () => ({
  id: 1, slug: 'demo', repo_url: 'https://github.com/o/r',
});

const { issueRoutes, readRequestComments } = require('../src/routes/issues');
const express = require('express');

// Requests are rows (services/requests.js), and the board is a query of
// them; an in-memory store stands in (tests/helpers/fake-requests.js): five
// open requests, newest first so the board reads #1..#5, and #142, closed,
// which only the single-issue route returns. #144 is a proposal's number.
const { installFakeRequests } = require('./helpers/fake-requests');
const BOARD = Array.from({ length: 5 }, (_, i) => ({
  number: i + 1,
  title: `issue ${i + 1}`,
  body: `body of #${i + 1}`,
  labels: ['usernode'],
  updatedAt: `2026-06-10T00:00:0${5 - i}Z`,
  user: 'someone',
}));
const CLOSED_142 = {
  number: 142,
  title: 'Toggle resets after refresh',
  body: 'Steps.\n\n**Source:** usernode user (reporter)',
  labels: ['usernode'],
  createdAt: '2026-06-01T00:00:00Z',
  updatedAt: '2026-06-09T00:00:00Z',
  closedAt: '2026-06-09T00:00:00Z',
  state: 'closed',
  user: 'usernode-bot',
};
const store = installFakeRequests(null, { 'o/r': [...BOARD, CLOSED_142] }, { pulls: { 'o/r': [144] } });
const realFetch = global.fetch;

/** The reads of `fn` made since `mark` (an index into store.reads). */
const readsSince = (mark, fn) => store.reads.slice(mark).filter((r) => r.fn === fn);

/** Empty again every thread the tests below give comments to. */
function clearThreads() {
  for (const n of [142, 1585]) store.setComments('o', 'r', n, []);
}

function startServer() {
  const app = express();
  app.use((req, res, next) => { req.user = { id: 7, username: 'tester' }; next(); });
  app.use(issueRoutes({}));
  return new Promise((resolve) => {
    const server = app.listen(0, () => resolve(server));
  });
}

test('github-issues route returns the open issue list (no 500)', async () => {
  const server = await startServer();
  try {
    const port = server.address().port;
    const res = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues`);
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.ok(Array.isArray(body.issues), 'issues must be an array');
    assert.strictEqual(body.issues.length, 5);
    assert.strictEqual(body.issues[0].number, 1);
    assert.strictEqual(body.truncatedList, false);
    // Plain (non-refresh) responses must not carry the refresh fields.
    assert.ok(!('refreshed' in body));
    assert.ok(!('refreshRetryMs' in body));
  } finally {
    server.close();
  }
});

// #6680: a request filed from a private design thread carries that thread's
// root message for its owner, so the page can link back to it. Another
// member's read of the same request gets null: the thread is private, and
// nothing about it may reach anyone else.
test('#6680: the single-request read carries fromThread for the thread owner alone', async () => {
  const previous = poolQueryHandler;
  const asked = [];
  poolQueryHandler = async (sql, params) => {
    if (/FROM private_threads/.test(sql) && /result_ref/.test(sql)) {
      asked.push(params);
      return { rows: params[0] === 7 ? [{ root_message_id: 17372 }] : [] };
    }
    return { rows: [] };
  };
  const asUser = (id) => {
    const app = express();
    app.use((req, res, next) => { req.user = { id, username: `user${id}` }; next(); });
    app.use(issueRoutes({}));
    return new Promise((resolve) => { const server = app.listen(0, () => resolve(server)); });
  };
  try {
    const mine = await asUser(7);
    try {
      const res = await realFetch(`http://127.0.0.1:${mine.address().port}/api/apps/demo/github-issues/142`);
      assert.strictEqual(res.status, 200);
      assert.deepStrictEqual((await res.json()).issue.fromThread, { rootId: 17372 });
    } finally { mine.close(); }

    const theirs = await asUser(8);
    try {
      const res = await realFetch(`http://127.0.0.1:${theirs.address().port}/api/apps/demo/github-issues/142`);
      assert.strictEqual(res.status, 200);
      assert.strictEqual((await res.json()).issue.fromThread, null, 'another member learns nothing of it');
    } finally { theirs.close(); }

    // The lookup asked for this viewer, this project and this number.
    assert.deepStrictEqual(asked[0], [7, 1, 142]);
  } finally {
    poolQueryHandler = previous;
  }
});

test('github-issues route ?refresh=1 returns issues plus refresh metadata', async () => {
  const server = await startServer();
  try {
    const port = server.address().port;
    const res = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues?refresh=1`);
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.ok(Array.isArray(body.issues), 'issues must be an array');
    assert.strictEqual(body.issues.length, 5);
    assert.strictEqual(typeof body.refreshed, 'boolean');
    assert.strictEqual(typeof body.refreshRetryMs, 'number');
  } finally {
    server.close();
  }
});

test('feedback report keeps the platform author visible after the body is cleared (#2427)', async () => {
  poolQueryHandler = async (sql) => {
    const s = String(sql);
    if (/FROM feedback_reports fr JOIN users/.test(s)) {
      return { rows: [{ n: 1, username: 'tester' }] };
    }
    return { rows: [] };
  };
  const server = await startServer();
  try {
    const port = server.address().port;
    const res = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues`);
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.strictEqual(body.issues.find((issue) => issue.number === 1).created_by_username, 'tester');
  } finally {
    poolQueryHandler = async () => ({ rows: [] });
    server.close();
  }
});

test('per-issue chatCount counts only human messages (msg_type=message)', async () => {
  // Answer the per-issue thread-count grouped query with rows shaped the
  // way Postgres would after the FILTER: issue #1 has 2 human messages
  // (plus system rows that must NOT be counted — hence the SQL assertion),
  // issue #2 has only system rows, so its filtered cnt is 0 while last_at
  // still reflects the system activity.
  let threadCountSql = null;
  poolQueryHandler = async (sql) => {
    const s = String(sql);
    if (/FROM chat_messages/.test(s) && /thread_type = 'issue'/.test(s) && /GROUP BY thread_ref/.test(s)) {
      threadCountSql = s;
      return {
        rows: [
          { n: 1, cnt: 2, last_at: '2026-06-12T00:00:00Z' },
          { n: 2, cnt: 0, last_at: '2026-06-11T00:00:00Z' },
        ],
      };
    }
    return { rows: [] };
  };
  const server = await startServer();
  try {
    const port = server.address().port;
    const res = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues`);
    assert.strictEqual(res.status, 200);
    const body = await res.json();

    // The badge count must be filtered to human messages; the activity
    // timestamp must NOT be (system rows still freshen the feed sort).
    assert.ok(threadCountSql, 'thread-count query was issued');
    assert.match(threadCountSql, /FILTER \(WHERE msg_type = 'message'\)/);
    assert.ok(!/MAX\(created_at\) FILTER/.test(threadCountSql),
      'last_at must aggregate over all thread rows');

    const byNumber = new Map(body.issues.map((i) => [i.number, i]));
    assert.strictEqual(byNumber.get(1).chatCount, 2);
    assert.strictEqual(byNumber.get(1).lastMessageAt, '2026-06-12T00:00:00Z');
    assert.strictEqual(byNumber.get(2).chatCount, 0);
    assert.strictEqual(byNumber.get(2).lastMessageAt, '2026-06-11T00:00:00Z');
    assert.strictEqual(byNumber.get(3).chatCount, 0);
  } finally {
    poolQueryHandler = async () => ({ rows: [] });
    server.close();
  }
});

// ── Staging mocks ───────────────────────────────────────────────────────
//
// In staging, ?demo=1 appends [Mock] requests so a preview has every card
// state to review. (#227's synthetic headless state on 900003/900005 went
// with the headless run.) IS_STAGING is a module-level const read at
// require time, so the staging tests re-require the route module under
// USERNODE_ENV=staging — the collaborator stubs at the top of this file
// are patched onto the modules' exports, so a fresh require still picks
// them up.

function stagingIssueRoutes() {
  const prevEnv = process.env.USERNODE_ENV;
  process.env.USERNODE_ENV = 'staging';
  delete require.cache[require.resolve('../src/routes/issues')];
  const { issueRoutes: routes } = require('../src/routes/issues');
  // Restore immediately — the handler captured IS_STAGING already — and
  // drop the staging-shaped module from the cache so any later require
  // gets a production-shaped copy again.
  if (prevEnv === undefined) delete process.env.USERNODE_ENV;
  else process.env.USERNODE_ENV = prevEnv;
  delete require.cache[require.resolve('../src/routes/issues')];
  return routes;
}

function startStagingServer() {
  const app = express();
  app.use((req, res, next) => { req.user = { id: 7, username: 'tester' }; next(); });
  app.use(stagingIssueRoutes()({}));
  return new Promise((resolve) => {
    const server = app.listen(0, () => resolve(server));
  });
}

test('staging ?demo=1 appends its mock requests, and no row carries a headless run', async () => {
  const server = await startStagingServer();
  try {
    const port = server.address().port;
    const res = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues?demo=1`);
    assert.strictEqual(res.status, 200);
    const body = await res.json();

    // 5 live issues + 19 appended mocks (900008 joined in #556, 900009 in
    // #617, 900010 in #683, 900011/900012 in #1010 as the targets of the
    // applying / retry-pending mock close proposals, 900013 with the
    // card-as-pointer revision — the deliberately BARE row, which the
    // staging attribute-enrichment block leaves alone so the 'no grey
    // placeholder chips' rule is reviewable — and 900014 in #1112 to make
    // the paused work state independently reviewable (900015/900016, the
    // answer-needed and draft-ready states, went with the headless run they
    // showed), and 900017 in #1251 — the untouched row mock proposal
    // 9000013 links to, so "an issue with an open proposal is still on the
    // board" is reviewable without any other work state muddying it, and
    // 900018 for the request the Homeroom bot is building, which carries a
    // synthetic `bot` and nothing else, and 9103 for #6213, the request the
    // bot handed back to a person whose discussion carries the seeded note
    // and its suggested replies, and 9107 for #6264, the request whose
    // discussion carries the bot's promise to tell someone when the update
    // was in and the line it posted when it was, and 9112 for #6399, the
    // request whose hand-back reason a later release lifted, and 9114/9115
    // for #6211, the pair whose discussions show the overlap note, its three
    // choices and the line saying what was chosen, and 9116 for #6581, the
    // request whose build failed twice with a reply under the first failure
    // note, and 9119 for #6867, the request whose build waits for building
    // credit, and 9111 for #6752, the request the bot read as filed on the
    // wrong project, whose discussion carries the note and its close vote).
    // #6503: the similar-title fixture adds one ordinary request, and 9007361
    // (1 Dec 2026) the request Homeroom bot is given about the ?demo=1
    // release that failed twice (routes/votes.js DEMO_RELEASE_STALL).
    assert.strictEqual(body.issues.length, 31);
    assert.ok(body.issues.some((i) => i.number === 9007361), 'the release stall\'s request');
    assert.strictEqual(body.issues.find((i) => i.number === 900001).similar.number, 9006503);
    assert.ok(!body.issues.some((i) => i.number === 900015 || i.number === 900016),
      'the headless work-state mocks are gone');

    // #6399: and opened by its address, as the shots do, the request whose
    // hand-back reason a later release lifted is there without ?demo=1.
    const lifted = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues/9112`);
    assert.strictEqual(lifted.status, 200);
    assert.strictEqual(
      (await lifted.json()).issue.title,
      'Staging demo: a request handed back over a plan the bot could not read',
    );

    // The headless run is retired: no row, mock or live, carries one.
    for (const issue of body.issues) {
      assert.ok(!('headless' in issue), `#${issue.number} carries no headless field`);
    }
  } finally {
    server.close();
  }
});

// ── #17: the Homeroom bot's work on a request ───────────────────────────
//
// 11 Nov 2026 (docs/plans/bot-one-model.md, step 3): each request carries
// where it stands (`standing`, its stored work state with the viewer's own
// `mine` and `voteOwed`), and `bot` ({ what, since }) is read off that same
// row (services/work-state.js botWorkOf). Here: the wiring, and that the
// list reads every request's row at once.

test('#17: each request carries where it stands, and what the Homeroom bot is doing on it, from its stored row', async () => {
  const asked = [];
  const row = (n, stage, line = null) => ({
    app_id: 1, slug: 'demo', app_name: 'Demo', item_kind: 'request', item_ref: n, issue_number: n, session_id: null,
    stage, why: null, reason: null, line, whose_move: 'bot', requester_id: null, since: '2026-10-03T10:00:00Z',
    updated_at: '2026-10-03T10:00:00Z', standing: {}, vote_open: false, lead_change_id: null,
  });
  poolQueryHandler = async (sql, params) => {
    const s = String(sql);
    if (/FROM work_states ws JOIN apps a ON a\.id = ws\.app_id/.test(s) && /ws\.item_ref = ANY\(\$2::int\[\]\)/.test(s)) {
      asked.push(params);
      return { rows: [row(2, 'reading'), row(4, 'building'), row(5, 'reading', { code: 'waiting' })] };
    }
    return { rows: [] };
  };
  const server = await startServer();
  try {
    const port = server.address().port;
    const res = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues`);
    assert.strictEqual(res.status, 200);
    const byNumber = new Map((await res.json()).issues.map((i) => [i.number, i]));
    assert.deepStrictEqual(byNumber.get(2).bot, { what: 'reading', since: '2026-10-03T10:00:00.000Z' });
    assert.deepStrictEqual(byNumber.get(4).bot, { what: 'building', since: '2026-10-03T10:00:00.000Z' });
    for (const n of [1, 3, 5]) assert.strictEqual(byNumber.get(n).bot, null, `#${n}: the bot is not on it`);
    // Its standing, the row its status card draws, with its words.
    assert.equal(byNumber.get(4).standing.stage, 'building');
    assert.deepStrictEqual(byNumber.get(4).standing.words.stage, { id: 'core:work.stage.building' });
    assert.deepStrictEqual([byNumber.get(4).standing.mine, byNumber.get(4).standing.voteOwed], [false, false]);
    assert.equal(byNumber.get(5).standing.stage, 'reading', 'nobody on it yet: still a standing');
    // Never in_progress: the bot is not a person to claim it from.
    assert.strictEqual(byNumber.get(4).in_progress, null);
    assert.strictEqual(asked.length, 1, 'one read for the whole list');
    assert.deepStrictEqual(asked[0][0], 1, 'for this app alone');
  } finally {
    poolQueryHandler = async () => ({ rows: [] });
    server.close();
  }
});


test('#17: a failed read of the bot\'s work leaves the list whole, with no `bot` anywhere', async () => {
  poolQueryHandler = async (sql) => {
    if (/'building' AS what/.test(String(sql))) throw new Error('boom');
    return { rows: [] };
  };
  const server = await startServer();
  try {
    const port = server.address().port;
    const res = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues`);
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.strictEqual(body.issues.length, 5);
    assert.ok(body.issues.every((i) => i.bot === null));
  } finally {
    poolQueryHandler = async () => ({ rows: [] });
    server.close();
  }
});

test('#17: staging gives mock 900018, and only it, a synthetic bot build; production never does', async () => {
  const staging = await startStagingServer();
  try {
    const port = staging.address().port;
    const res = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues?demo=1`);
    const byNumber = new Map((await res.json()).issues.map((i) => [i.number, i]));
    const bot = byNumber.get(900018).bot;
    assert.strictEqual(bot.what, 'building');
    assert.ok(Date.parse(bot.since) < Date.now(), 'started a while ago');
    assert.strictEqual(byNumber.get(900018).in_progress, null, 'and nothing else marks it');
    assert.ok(!('headless' in byNumber.get(900018)));
    for (const [n, issue] of byNumber) {
      if (n !== 900018) assert.strictEqual(issue.bot, null, `#${n} has no bot work`);
    }
    // Opened by its address, the same.
    const one = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues/900018?demo=1`);
    assert.strictEqual((await one.json()).issue.bot.what, 'building');
  } finally {
    staging.close();
  }
  const prod = await startServer();
  try {
    const port = prod.address().port;
    const res = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues?demo=1`);
    assert.ok((await res.json()).issues.every((i) => i.bot === null), 'production synthesizes nothing');
  } finally {
    prod.close();
  }
});

test('#4530: the bot\'s demo door draws one request it waits on an answer for; nothing else, and never in production', async () => {
  const staging = await startStagingServer();
  try {
    const port = staging.address().port;
    const list = async (qs) => new Map((await (await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues${qs}`)).json())
      .issues.map((i) => [i.number, i]));
    const drawn = await list('?demo=1&bot=1');
    assert.deepEqual(drawn.get(900001).botAwaits, { kind: 'question', messageId: null });
    for (const [n, issue] of drawn) {
      if (n !== 900001) assert.strictEqual(issue.botAwaits, null, `#${n} is not waited on`);
    }
    assert.ok([...(await list('?demo=1')).values()].every((i) => i.botAwaits === null), 'not without the door');
  } finally {
    staging.close();
  }
  const prod = await startServer();
  try {
    const port = prod.address().port;
    const res = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues?demo=1&bot=1`);
    assert.ok((await res.json()).issues.every((i) => i.botAwaits === null), 'production synthesizes nothing');
  } finally {
    prod.close();
  }
});

// ── #287: per-viewer proposal session → "Create new proposal" swap ───────
//
// GET /github-issues exposes myPrSessionId — the viewer's own most recent
// non-archived dev chat started from each issue's start-work button
// (created_from_issue_number). The row swaps "Create proposal" → "Create
// new proposal" when it's set. The lookup must be per-viewer (user_id-scoped)
// and exclude archived rows so the button reverts after abandonment.

test('myPrSessionId is populated from the viewer proposal session lookup', async () => {
  let prSql = null;
  let prParams = null;
  poolQueryHandler = async (sql, params) => {
    const s = String(sql);
    if (/created_from_issue_number IS NOT NULL/.test(s)) {
      prSql = s;
      prParams = params;
      // DISTINCT ON (created_from_issue_number) → one row per issue.
      return { rows: [{ n: 2, id: 42 }] };
    }
    return { rows: [] };
  };
  const server = await startServer();
  try {
    const port = server.address().port;
    const res = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues`);
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    const byNumber = new Map(body.issues.map((i) => [i.number, i]));

    // Issue #2 has a linked session; the rest are null.
    assert.strictEqual(byNumber.get(2).myPrSessionId, 42);
    for (const n of [1, 3, 4, 5]) {
      assert.strictEqual(byNumber.get(n).myPrSessionId, null, `#${n} has no session`);
    }

    // The lookup is per-viewer (user_id) and excludes archived sessions.
    assert.ok(prSql, 'Create-PR session query was issued');
    assert.match(prSql, /user_id = \$2/);
    assert.match(prSql, /status <> 'archived'/);
    // #6385: the viewer's posted plan is not their session (unaliased here,
    // this query reads chat_sessions directly).
    assert.match(prSql, /AND NOT \(source IS NOT DISTINCT FROM 'request_spec' AND branch_name IS NULL\)/);
    assert.deepStrictEqual(prParams, [1, 7]); // [app.id, req.user.id]
  } finally {
    poolQueryHandler = async () => ({ rows: [] });
    server.close();
  }
});

test('myPrSessionId is null for every issue when the viewer has no session', async () => {
  const server = await startServer();
  try {
    const port = server.address().port;
    const res = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues`);
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    for (const issue of body.issues) {
      assert.strictEqual(issue.myPrSessionId, null);
    }
  } finally {
    server.close();
  }
});

test('staging synthesizes myPrSessionId on mock 900007 only', async () => {
  const server = await startStagingServer();
  try {
    const port = server.address().port;
    const res = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues?demo=1`);
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    const byNumber = new Map(body.issues.map((i) => [i.number, i]));

    // Two-state label mapping (rendered in app-view.js _renderIssueRow):
    //   myPrSessionId set  ⇒ "Create new proposal"
    //   myPrSessionId null ⇒ "Create proposal"
    // 900007 gets a synthetic session id so the "Create new proposal" state
    // renders in a staging preview.
    assert.strictEqual(byNumber.get(900007).myPrSessionId, 900007);
    // Every other mock and live issue stays on "Create proposal".
    for (const n of [900001, 900002, 900003, 900004, 900005, 1, 2, 3, 4, 5]) {
      assert.strictEqual(byNumber.get(n).myPrSessionId, null, `#${n} stays Create proposal`);
    }
  } finally {
    server.close();
  }
});

test('staging does not clobber a real proposal session on mock 900007', async () => {
  poolQueryHandler = async (sql) => {
    const s = String(sql);
    if (/created_from_issue_number IS NOT NULL/.test(s)) {
      return { rows: [{ n: 900007, id: 777 }] };
    }
    return { rows: [] };
  };
  const server = await startStagingServer();
  try {
    const port = server.address().port;
    const res = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues?demo=1`);
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    const byNumber = new Map(body.issues.map((i) => [i.number, i]));
    // The real session id wins over the synthetic one.
    assert.strictEqual(byNumber.get(900007).myPrSessionId, 777);
  } finally {
    poolQueryHandler = async () => ({ rows: [] });
    server.close();
  }
});

test('production never synthesizes a Create-PR session', async () => {
  const server = await startServer();
  try {
    const port = server.address().port;
    const res = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues?demo=1`);
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    for (const issue of body.issues) {
      assert.strictEqual(issue.myPrSessionId, null);
    }
  } finally {
    server.close();
  }
});

test('production never appends mock requests', async () => {
  // The module-level routes were required with no USERNODE_ENV, i.e.
  // production-shaped: ?demo=1 is a no-op (no mocks appended), and no row
  // carries a headless field (the headless run is retired).
  const server = await startServer();
  try {
    const port = server.address().port;
    const res = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues?demo=1`);
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.strictEqual(body.issues.length, 5);
    for (const issue of body.issues) {
      assert.ok(issue.number < 900000, 'no mock rows outside staging');
      assert.ok(!('headless' in issue));
    }
  } finally {
    server.close();
  }
});

// ── #396: GET /api/apps/:slug/github-issues/:number/comments ─────────────
//
// The lazy, collab-gated comment-thread endpoint for the Dev topic view.
// It calls github.fetchIssueComments + clipIssueComments and returns
// { comments, truncated, note? }. In staging an empty/unavailable live
// thread falls back to stagingMockIssueComments so the section is
// reviewable. These tests give the store's thread its comments
// (store.setComments), emptying it again afterwards.

test('comments endpoint returns the clipped live thread (collab-gated, merged shape)', async () => {
  store.setComments('o', 'r', 142, [
    { author: 'reporter', body: 'It only happens on mobile.', createdAt: '2026-06-10T00:00:00Z' },
    { author: 'usernode-bot', body: 'Per-device, then?', createdAt: '2026-06-11T00:00:00Z' },
  ]);
  const server = await startServer();
  try {
    const port = server.address().port;
    const res = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues/142/comments`);
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.strictEqual(body.comments.length, 2);
    assert.strictEqual(body.comments[0].author, 'reporter');
    assert.strictEqual(body.comments[1].author, 'usernode-bot');
    assert.strictEqual(body.truncated, false);
  } finally {
    clearThreads();
    server.close();
  }
});

// #6497: a request's page reads its comments through readRequestComments.
// Its first-page read asks for the reader's maximum (300), so a 40-comment
// thread arrives whole; the comments route keeps its newest 30.
test('#6497: readRequestComments keeps a 40-comment thread whole at the request ceiling', async () => {
  const many = Array.from({ length: 40 }, (_, i) => ({
    id: i + 1,
    author: i === 4 ? 'usernode-bot' : `person${i + 1}`,
    body: `comment ${i + 1}`,
    createdAt: new Date(Date.UTC(2026, 10, 1, 0, i)).toISOString(),
  }));
  store.setComments('o', 'r', 142, many);
  const app = { id: 1, repo_url: 'https://github.com/o/r' };
  const fakePool = { query: async () => ({ rows: [] }) };
  const full = await readRequestComments(fakePool, app, 142, { max: github.ISSUE_COMMENTS_MAX });
  assert.strictEqual(full.comments.length, 40, '40 of 40, not the newest 30');
  assert.strictEqual(full.truncated, false);
  const clipped = await readRequestComments(fakePool, app, 142);
  assert.strictEqual(clipped.comments.length, 30, 'the comments route keeps its newest 30');
  assert.strictEqual(clipped.truncated, true);

  // #3693: the bot's post the thread already carries is left out before the
  // clip, so it never takes one of the 40 places.
  const live = require('../src/services/homeroom-bot-live');
  const prev = live.threadCopiedCommentIds;
  live.threadCopiedCommentIds = async () => new Set(['5']);
  try {
    const without = await readRequestComments(fakePool, app, 142, { max: github.ISSUE_COMMENTS_MAX });
    assert.strictEqual(without.comments.length, 39);
    assert.ok(!without.comments.some((c) => c.body === 'comment 5'), 'the bot copy is not drawn twice');
  } finally {
    live.threadCopiedCommentIds = prev;
    clearThreads();
  }
});

test('comments endpoint 404s when the app is not accessible to the viewer', async () => {  const prev = appAccess.getAppForUser;
  appAccess.getAppForUser = async () => null;
  const server = await startServer();
  try {
    const port = server.address().port;
    const res = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues/142/comments`);
    assert.strictEqual(res.status, 404);
  } finally {
    appAccess.getAppForUser = prev;
    server.close();
  }
});

test('staging comments endpoint serves mock thread (with a bot comment) on an empty live fetch', async () => {
  // The store's thread is empty → staging falls back to the mocks.
  const server = await startStagingServer();
  try {
    const port = server.address().port;
    const res = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues/900001/comments?demo=1`);
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    // Three rows of its own, over the three-row stamp ladder every mock
    // thread now opens with (#1808): an earlier year, six weeks back, a few
    // days back, so the three branches the stamp formats are all on screen.
    // Plus the long reply every thread closes with (#2556), which is what
    // gives the comment clamp something to hide in a preview.
    assert.strictEqual(body.comments.length, 7, 'mock 900001 thread has 7 comments');
    assert.ok(body.comments.some((c) => c.author === 'usernode-bot'), 'includes a bot-authored comment');
    assert.strictEqual(body.comments[0].createdAt, '2024-03-05T09:15:00Z',
      'the ladder leads with a fixed earlier year, so that branch stays reachable');
    const days = (iso) => (Date.now() - Date.parse(iso)) / 86400000;
    assert.ok(days(body.comments[1].createdAt) > 7,
      'the second rung is past the relative floor');
    assert.ok(days(body.comments[2].createdAt) < 7,
      'and the third is inside it');
  } finally {
    clearThreads();
    server.close();
  }
});

test('staging demo mode serves a MOCK issue’s thread without the live round trip', async () => {
  // Proposal 3850: the declared issue-page check found no comment bubbles on
  // staging while passing locally. Locally GitHub is off and the mocks are
  // immediate; on staging the route first asked GitHub about an issue that
  // does not exist, and from a preview container whose outbound fetch hangs
  // that wait outlived the runner's five-second presence poll.
  const mark = store.reads.length;
  const liveCalls = () => readsSince(mark, 'comments').length;
  const server = await startStagingServer();
  try {
    const port = server.address().port;
    const res = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues/900008/comments?demo=1`);
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.ok(body.comments.length > 0, 'the mock row gets its stand-in thread');
    assert.ok(body.comments.some((c) => c.author === 'usernode-bot'));
    assert.strictEqual(liveCalls(), 0, 'no live read for a number no real issue has');

    // Without ?demo=1 the same row still goes through the live fetch first
    // (and falls back): demo mode is the only thing that short-circuits.
    const plain = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues/900008/comments`);
    assert.strictEqual(plain.status, 200);
    assert.strictEqual(liveCalls(), 1, 'the live read is skipped ONLY in demo mode');
  } finally {
    clearThreads();
    server.close();
  }
});

test('staging substitutes a thread for a REAL issue number too, with dated comments', async () => {
  // The fallback exists so the comment section is REVIEWABLE in a preview.
  // It used to be a lookup table over stagingMockIssues' own 900001-900003
  // and returned [] for every other number, so the case it was written for
  // -- a prod-cloned board whose freshly triaged requests carry no replies
  // yet -- got nothing. The feed's inline slot rendered blank on every row
  // and the declared check asserting a rendered relative age (#1585) had
  // nothing to find, on every proposal, against code none of them touched.
  //
  // `createdAt` on every comment is the load-bearing part: AppView's
  // _feedCommentsHtml emits `.dev-feed-comment-time` only when relTime()
  // returns something, so a thread without dates would still render no age.
  const server = await startStagingServer();
  try {
    const port = server.address().port;
    const res = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues/1585/comments?demo=1`);
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.ok(body.comments.length > 0, 'a real issue number gets a stand-in thread');
    assert.ok(body.comments.some((c) => c.author === 'usernode-bot'), 'includes a bot-authored comment');
    for (const c of body.comments) {
      assert.ok(/^\[Mock\]/.test(c.body), 'every stand-in body is marked [Mock]');
      assert.ok(Number.isFinite(Date.parse(c.createdAt)),
        'every comment carries a parseable createdAt, or no relative age renders');
    }
    // Oldest-first, the order fetchIssueComments returns.
    const times = body.comments.map((c) => Date.parse(c.createdAt));
    assert.deepStrictEqual(times, [...times].sort((a, b) => a - b), 'oldest first');
    // #2556: the thread ends with a deliberately LONG reply, so the clamp
    // and its "Show more" have something to hide in a preview. It is LAST
    // because the Workshop's inline slot renders only the final two
    // comments — a long row further up would be invisible on the surface
    // the clamp matters most on.
    const last = body.comments[body.comments.length - 1];
    assert.ok(last.body.length > 600,
      'the stand-in thread carries a comment long enough to be clamped');
    assert.ok(/^\[Mock\]/.test(last.body), 'and it is marked like every other row');
  } finally {
    clearThreads();
    server.close();
  }
});

test('production never substitutes a thread for a real issue number either', async () => {
  const server = await startServer();
  try {
    const port = server.address().port;
    const res = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues/1585/comments`);
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.deepStrictEqual(body.comments, [], 'the broadened stand-in stays staging-only');
  } finally {
    clearThreads();
    server.close();
  }
});

test('production comments endpoint never substitutes mocks (empty stays empty)', async () => {
  const server = await startServer();
  try {
    const port = server.address().port;
    const res = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues/900001/comments`);
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.deepStrictEqual(body.comments, []);
    assert.strictEqual(body.truncated, false);
  } finally {
    clearThreads();
    server.close();
  }
});

// ── The before/after shots copies: staging with no GitHub ───────────────
//
// The copies run as staging with no GitHub configured, so requestsOn() is
// false there and the board serves its mocks alone. The two reads that open
// ONE request still read the stored row: a copy is a production clone, its
// seeds write fixture requests, and before this every request page on one
// answered 404 and bounced to the hub (PR 6898's fixture 900095, PR 6531's
// real #6552). Every staging test above runs with GitHub on, which is why
// none of them saw it.

async function withoutGithub(fn) {
  const prev = github.isEnabled;
  github.isEnabled = () => false;
  try {
    return await fn();
  } finally {
    github.isEnabled = prev;
  }
}

test('a staging copy without GitHub opens a stored request by its address, the mock as the fallback', async () => {
  await withoutGithub(async () => {
    const server = await startStagingServer();
    try {
      const port = server.address().port;
      const stored = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues/142`);
      assert.strictEqual(stored.status, 200, 'a stored request opens, where it used to 404');
      assert.strictEqual((await stored.json()).issue.title, 'Toggle resets after refresh');

      const mock = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues/900014`);
      assert.strictEqual(mock.status, 200, 'a mock number still opens, from the fallback');
      assert.match((await mock.json()).issue.title, /^\[Mock\]/);

      const none = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues/777`);
      assert.strictEqual(none.status, 404, 'a number that is neither still answers 404');
    } finally {
      server.close();
    }
  });
});

test('a staging copy without GitHub serves a stored request its own thread, not a stand-in', async () => {
  store.setComments('o', 'r', 142, [
    { author: 'reporter', body: 'It only happens on mobile.', createdAt: '2026-06-10T00:00:00Z' },
  ]);
  await withoutGithub(async () => {
    const server = await startStagingServer();
    try {
      const port = server.address().port;
      const res = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues/142/comments`);
      assert.strictEqual(res.status, 200);
      const body = await res.json();
      assert.deepStrictEqual(body.comments.map((c) => [c.author, c.body]),
        [['reporter', 'It only happens on mobile.']], 'the stored thread, with no [Mock] rows');
    } finally {
      clearThreads();
      server.close();
    }
  });
});

test('a staging copy without GitHub still lists only the mocks on its board, as before', async () => {
  await withoutGithub(async () => {
    const server = await startStagingServer();
    try {
      const port = server.address().port;
      const res = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues`);
      assert.strictEqual(res.status, 200);
      const numbers = (await res.json()).issues.map((i) => i.number);
      assert.ok(numbers.includes(900001), 'the mocks are served');
      assert.ok(!numbers.some((n) => n >= 1 && n <= 5), 'the stored board is not listed: only the single reads changed');
    } finally {
      server.close();
    }
  });
});

// ── #3693: the Homeroom bot's posts, once ────────────────────────────────
//
// The bot says each thing on GitHub AND in the issue's own thread, and the
// request page draws both threads, so "Homeroom bot is looking at this
// request" read twice. The comments route leaves out the bot's comments
// whose thread copy it recorded (homeroom_bot_posts), by comment id.

const BOT_THREAD = [
  { id: 3001, author: 'reporter', body: 'Dark mode please.', createdAt: '2026-10-02T18:20:00Z' },
  { id: 3002, author: 'usernode-bot', body: 'Homeroom bot is looking at this request.', createdAt: '2026-10-02T18:24:00Z' },
  { id: 3003, author: 'usernode-bot', body: 'Homeroom bot wrote a plan for this request.', createdAt: '2026-10-02T18:27:00Z' },
  { id: 3004, author: 'usernode-bot', body: 'Thanks for the report.', createdAt: '2026-10-02T18:30:00Z' },
];

function stubBotThread(comments = BOT_THREAD, number = 142) {
  store.setComments('o', 'r', number, comments);
}

test('#3693: the bot\'s comments its Homeroom thread already carries are left out, by id', async () => {
  stubBotThread();
  const asked = [];
  poolQueryHandler = async (sql, params) => {
    if (/FROM homeroom_bot_posts/.test(String(sql))) {
      asked.push({ sql: String(sql), params });
      // pg hands a BIGINT back as a string.
      return { rows: [{ github_comment_id: '3002' }, { github_comment_id: '3003' }] };
    }
    return { rows: [] };
  };
  const server = await startServer();
  try {
    const port = server.address().port;
    const res = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues/142/comments`);
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.deepStrictEqual(body.comments.map((c) => c.body), [
      'Dark mode please.',
      // A bot comment with no thread copy is the one place it was said.
      'Thanks for the report.',
    ]);
    assert.strictEqual(body.truncated, false);
    assert.ok(body.comments.every((c) => !('id' in c)), 'the response keeps its shape');

    assert.strictEqual(asked.length, 1);
    assert.deepStrictEqual(asked[0].params, [1, 142], 'this app, this issue');
    // Only a thread copy that landed in THIS issue's thread and still stands.
    assert.match(asked[0].sql, /JOIN chat_messages m/);
    assert.match(asked[0].sql, /m\.thread_type = 'issue' AND m\.thread_ref = p\.issue_number/);
    assert.match(asked[0].sql, /m\.deleted_at IS NULL/);
    assert.match(asked[0].sql, /p\.github_comment_id IS NOT NULL/);
  } finally {
    clearThreads();
    poolQueryHandler = async () => ({ rows: [] });
    server.close();
  }
});

test('#3693: the bot\'s posts are left out BEFORE the clip, so they never take a place', async () => {
  // One bot post, then the 30 people's comments the clip keeps: had the
  // bot post been counted, the clip would report earlier comments dropped.
  const people = Array.from({ length: 30 }, (_, k) => ({
    id: 4000 + k, author: `person-${k}`, body: `reply ${k}`, createdAt: '2026-10-02T19:00:00Z',
  }));
  stubBotThread([BOT_THREAD[1], ...people]);
  poolQueryHandler = async (sql) => (/FROM homeroom_bot_posts/.test(String(sql))
    ? { rows: [{ github_comment_id: '3002' }] }
    : { rows: [] });
  const server = await startServer();
  try {
    const port = server.address().port;
    const res = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues/142/comments`);
    const body = await res.json();
    assert.strictEqual(body.comments.length, 30);
    assert.strictEqual(body.truncated, false, 'nothing a reader could want was dropped');
  } finally {
    clearThreads();
    poolQueryHandler = async () => ({ rows: [] });
    server.close();
  }
});

test('#3693: a failed lookup shows the whole thread, as before', async () => {
  stubBotThread();
  poolQueryHandler = async (sql) => {
    if (/FROM homeroom_bot_posts/.test(String(sql))) throw new Error('relation does not exist');
    return { rows: [] };
  };
  const server = await startServer();
  try {
    const port = server.address().port;
    const res = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues/142/comments`);
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.strictEqual(body.comments.length, BOT_THREAD.length);
  } finally {
    clearThreads();
    poolQueryHandler = async () => ({ rows: [] });
    server.close();
  }
});

test('#3693: staging does not fill a thread emptied by the dedupe with fixtures', async () => {
  // The staging fallback is for a thread that was empty as read. A thread
  // that only held the bot's thread copies is exactly what a reviewer of
  // this fix has to see empty.
  stubBotThread([BOT_THREAD[1], BOT_THREAD[2]], 1585);
  poolQueryHandler = async (sql) => (/FROM homeroom_bot_posts/.test(String(sql))
    ? { rows: [{ github_comment_id: '3002' }, { github_comment_id: '3003' }] }
    : { rows: [] });
  const server = await startStagingServer();
  try {
    const port = server.address().port;
    const res = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues/1585/comments`);
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.deepStrictEqual(body.comments, []);
  } finally {
    clearThreads();
    poolQueryHandler = async () => ({ rows: [] });
    server.close();
  }
});

test('#3693: the staging spec comment is as long as a real one, so the route clips it like one', async () => {
  // dapp.json's check on issue 900003 asserts the spec renders as a spec
  // card. With a short fixture it passed while every real request showed
  // the raw `<details>` markers: a real spec is clipped, its close cut off.
  const server = await startStagingServer();
  try {
    const port = server.address().port;
    const res = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues/900003/comments?demo=1`);
    const body = await res.json();
    const spec = body.comments.find((c) => /<details><summary>The plan<\/summary>/.test(c.body));
    assert.ok(spec, 'the thread carries the bot\'s spec comment');
    assert.match(spec.body, /… \[truncated\]$/, 'clipped, as a real spec is');
    assert.doesNotMatch(spec.body, /<\/details>/, 'with its close cut off');
  } finally {
    server.close();
  }
});

// ── "In progress" status: dispatch-derived sessions + manual claims ──────
//
// GET /github-issues composes per-issue `in_progress` from (a) LIVE
// non-headless sessions whose linked_issues contain the number and (b)
// live issue_claims rows (7-day activity-based expiry, computed against
// the thread's last_at). The chip's link `target` is chosen server-side
// per viewer: proposal > own session > shared session > null.

const {
  pickInProgressTarget, composeInProgress, ISSUE_CLAIM_TTL_DAYS,
} = require('../src/routes/issues');

test('in_progress session query filters to live rows only (status + paused window + non-headless)', async () => {
  let ipSql = null;
  let ipParams = null;
  poolQueryHandler = async (sql, params) => {
    const s = String(sql);
    if (/UNNEST\(cs\.linked_issues\)/.test(s)) {
      ipSql = s;
      ipParams = params;
      return { rows: [] };
    }
    return { rows: [] };
  };
  const server = await startServer();
  try {
    const port = server.address().port;
    const res = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues`);
    assert.strictEqual(res.status, 200);
    assert.ok(ipSql, 'in-progress session query was issued');
    assert.match(ipSql, /is_headless = FALSE/);
    assert.match(ipSql, /status IN \('active','promoted','merging'\)/);
    assert.match(ipSql, /status = 'paused'/);
    assert.match(ipSql, /make_interval\(days => \$2\)/);
    // #6385: a person's posted plan (a planning record with no branch) is
    // not work, the rule issue-proposal-ref.js already applies.
    assert.match(ipSql, /AND NOT \(cs\.source IS NOT DISTINCT FROM 'request_spec' AND cs\.branch_name IS NULL\)/);
    assert.deepStrictEqual(ipParams, [1, 7]); // [app.id, IN_PROGRESS_PAUSED_WINDOW_DAYS]
  } finally {
    poolQueryHandler = async () => ({ rows: [] });
    server.close();
  }
});

test('in_progress serializes count/users/mine and targets the viewer\'s own session', async () => {
  poolQueryHandler = async (sql) => {
    const s = String(sql);
    if (/UNNEST\(cs\.linked_issues\)/.test(s)) {
      return {
        rows: [{
          n: 2, id: 50, user_id: 7, status: 'active', shared_at: null,
          last_activity_at: '2026-06-12T00:00:00Z', created_at: '2026-06-11T00:00:00Z',
          username: 'tester',
        }],
      };
    }
    return { rows: [] };
  };
  const server = await startServer();
  try {
    const port = server.address().port;
    const res = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues`);
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    const byNumber = new Map(body.issues.map((i) => [i.number, i]));

    const ip = byNumber.get(2).in_progress;
    assert.ok(ip, 'issue #2 is in progress');
    assert.strictEqual(ip.count, 1);
    assert.deepStrictEqual(ip.users, ['tester']);
    assert.strictEqual(ip.mine, true);
    assert.deepStrictEqual(ip.claims, []);
    assert.deepStrictEqual(ip.target, { kind: 'session-own', sessionId: 50 });
    // #1112: per-session detail, so the FE can say WHICH of the seven work
    // states this is rather than the old catch-all "In progress".
    assert.strictEqual(ip.peopleTotal, 1);
    assert.strictEqual(ip.sessions.length, 1);
    assert.strictEqual(ip.sessions[0].sessionId, 50);
    assert.strictEqual(ip.sessions[0].username, 'tester');
    assert.strictEqual(ip.sessions[0].mine, true);
    assert.strictEqual(ip.sessions[0].status, 'active');
    assert.strictEqual(ip.sessions[0].busy, false);
    assert.strictEqual(ip.sessions[0].lastActivityAt, '2026-06-12T00:00:00Z');

    for (const n of [1, 3, 4, 5]) {
      assert.strictEqual(byNumber.get(n).in_progress, null, `#${n} not in progress`);
    }
  } finally {
    poolQueryHandler = async () => ({ rows: [] });
    server.close();
  }
});

// #6385: posting a plan on a request writes a `chat_sessions` row with
// source 'request_spec', no branch, paused (request-specs.js). That record is
// not work on the request, so it is neither in_progress nor the viewer's own
// session — the page then offers a start instead of "Continue your work".
// A planning record that carries a branch still counts.
test('a request whose only linked session is a branchless planning record shows no work in progress', async () => {
  const PLANNING = {
    n: 1, id: 70, user_id: 7, status: 'paused', shared_at: null,
    last_activity_at: '2026-06-12T00:00:00Z', created_at: '2026-06-11T00:00:00Z',
    username: 'tester', source: 'request_spec', branch_name: null,
  };
  const REAL = { ...PLANNING, n: 2, id: 71, status: 'active', branch_name: 'dev/x' };
  const rows = [PLANNING, REAL];
  // The mock applies each query's own exclusion, so the assertions below fail
  // as the page would if either query stopped carrying it.
  const excluded = (s) => /AND NOT \((cs\.)?source IS NOT DISTINCT FROM 'request_spec' AND (cs\.)?branch_name IS NULL\)/.test(s);
  const live = (s) => rows.filter((r) => !(excluded(s) && r.source === 'request_spec' && r.branch_name === null));
  let ipSql = null;
  let prSql = null;
  poolQueryHandler = async (sql) => {
    const s = String(sql);
    if (/UNNEST\(cs\.linked_issues\)/.test(s)) {
      ipSql = s;
      return { rows: live(s) };
    }
    if (/created_from_issue_number IS NOT NULL/.test(s)) {
      prSql = s;
      return { rows: live(s).map((r) => ({ n: r.n, id: r.id })) };
    }
    return { rows: [] };
  };
  const server = await startServer();
  try {
    const port = server.address().port;
    const res = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues`);
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    const byNumber = new Map(body.issues.map((i) => [i.number, i]));

    assert.ok(ipSql && prSql, 'both session reads were issued');
    assert.strictEqual(byNumber.get(1).in_progress, null, 'a posted plan is not work in progress');
    assert.strictEqual(byNumber.get(1).myPrSessionId, null, 'and not the viewer\'s own session');
    // A planning record that carries a branch is real work, as before.
    assert.strictEqual(byNumber.get(2).in_progress.count, 1);
    assert.deepStrictEqual(byNumber.get(2).in_progress.users, ['tester']);
    assert.strictEqual(byNumber.get(2).myPrSessionId, 71);
  } finally {
    poolQueryHandler = async () => ({ rows: [] });
    server.close();
  }
});

test('another user\'s PRIVATE session marks in-progress but yields no target', async () => {
  poolQueryHandler = async (sql) => {
    if (/UNNEST\(cs\.linked_issues\)/.test(String(sql))) {
      return {
        rows: [{
          n: 1, id: 60, user_id: 99, status: 'active', shared_at: null,
          last_activity_at: '2026-06-12T00:00:00Z', created_at: '2026-06-11T00:00:00Z',
          username: 'maya',
        }],
      };
    }
    return { rows: [] };
  };
  const server = await startServer();
  try {
    const port = server.address().port;
    const body = await (await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues`)).json();
    const ip = body.issues.find((i) => i.number === 1).in_progress;
    assert.ok(ip);
    assert.strictEqual(ip.mine, false);
    assert.deepStrictEqual(ip.users, ['maya']);
    assert.strictEqual(ip.target, null, 'private work stays unlinked');
  } finally {
    poolQueryHandler = async () => ({ rows: [] });
    server.close();
  }
});

test('pickInProgressTarget: proposal > own session > shared session, recency tie-break', () => {
  const mk = (over) => ({
    id: 1, user_id: 99, status: 'active', shared_at: null,
    last_activity_at: '2026-06-10T00:00:00Z', created_at: '2026-06-09T00:00:00Z',
    ...over,
  });
  const viewer = 7;

  // A promoted session wins over the viewer's own and a shared one.
  assert.deepStrictEqual(
    pickInProgressTarget([
      mk({ id: 10, status: 'promoted' }),
      mk({ id: 11, user_id: viewer }),
      mk({ id: 12, shared_at: '2026-06-10T00:00:00Z' }),
    ], viewer),
    { kind: 'proposal', sessionId: 10 }
  );
  // 'merging' counts as the proposal class too.
  assert.deepStrictEqual(
    pickInProgressTarget([mk({ id: 13, status: 'merging' })], viewer),
    { kind: 'proposal', sessionId: 13 }
  );
  // Own beats shared.
  assert.deepStrictEqual(
    pickInProgressTarget([
      mk({ id: 11, user_id: viewer }),
      mk({ id: 12, shared_at: '2026-06-10T00:00:00Z' }),
    ], viewer),
    { kind: 'session-own', sessionId: 11 }
  );
  // Shared when nothing closer to the viewer exists.
  assert.deepStrictEqual(
    pickInProgressTarget([mk({ id: 12, shared_at: '2026-06-10T00:00:00Z' })], viewer),
    { kind: 'session-shared', sessionId: 12 }
  );
  // Others' private sessions → no target at all.
  assert.strictEqual(pickInProgressTarget([mk({ id: 14 })], viewer), null);
  // Two candidates in one class → most recently active wins.
  assert.deepStrictEqual(
    pickInProgressTarget([
      mk({ id: 20, status: 'promoted', last_activity_at: '2026-06-10T00:00:00Z' }),
      mk({ id: 21, status: 'promoted', last_activity_at: '2026-06-12T00:00:00Z' }),
    ], viewer),
    { kind: 'proposal', sessionId: 21 }
  );
  // Claims-only (no sessions) → null; composeInProgress mirrors that.
  assert.strictEqual(pickInProgressTarget([], viewer), null);
});

test('claims serialize oldest-first with expiresAt; expired ones are filtered per claim', async () => {
  const now = Date.now();
  const daysAgo = (d) => new Date(now - d * 24 * 3600 * 1000).toISOString();
  poolQueryHandler = async (sql) => {
    const s = String(sql);
    if (/FROM issue_claims/.test(s)) {
      return {
        rows: [
          { n: 1, user_id: 8, claimed_at: daysAgo(8), username: 'stale-user' }, // expired
          { n: 1, user_id: 7, claimed_at: daysAgo(1), username: 'tester' },     // live
        ],
      };
    }
    return { rows: [] };
  };
  const server = await startServer();
  try {
    const port = server.address().port;
    const body = await (await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues`)).json();
    const ip = body.issues.find((i) => i.number === 1).in_progress;
    assert.ok(ip, 'live claim keeps the issue in progress');
    assert.strictEqual(ip.count, 0);
    assert.strictEqual(ip.claims.length, 1, 'the >7d-idle claim is filtered out');
    assert.strictEqual(ip.claims[0].username, 'tester');
    assert.strictEqual(ip.claims[0].mine, true);
    assert.strictEqual(ip.claims[0].userId, 7);
    assert.ok(ip.claims[0].expiresAt, 'expiresAt is precomputed server-side');
    assert.strictEqual(ip.mine, true);
    assert.strictEqual(ip.target, null, 'claims-only status is not a link');
  } finally {
    poolQueryHandler = async () => ({ rows: [] });
    server.close();
  }
});

test('recent thread activity keeps an old claim alive (GREATEST rule)', async () => {
  const now = Date.now();
  const daysAgo = (d) => new Date(now - d * 24 * 3600 * 1000).toISOString();
  poolQueryHandler = async (sql) => {
    const s = String(sql);
    if (/FROM issue_claims/.test(s)) {
      return { rows: [{ n: 2, user_id: 8, claimed_at: daysAgo(10), username: 'maya' }] };
    }
    if (/FROM chat_messages/.test(s) && /GROUP BY thread_ref/.test(s)) {
      return { rows: [{ n: 2, cnt: 3, last_at: daysAgo(1) }] };
    }
    return { rows: [] };
  };
  const server = await startServer();
  try {
    const port = server.address().port;
    const body = await (await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues`)).json();
    const ip = body.issues.find((i) => i.number === 2).in_progress;
    assert.ok(ip, 'a 10-day-old claim with fresh discussion is still live');
    assert.strictEqual(ip.claims.length, 1);
    assert.strictEqual(ip.claims[0].username, 'maya');
    // expiresAt keys off the thread's last activity, not the stale claimed_at.
    const expires = Date.parse(ip.claims[0].expiresAt);
    const expected = Date.parse(daysAgo(1)) + ISSUE_CLAIM_TTL_DAYS * 24 * 3600 * 1000;
    assert.ok(Math.abs(expires - expected) < 5000, 'expiry extends from thread last_at');
  } finally {
    poolQueryHandler = async () => ({ rows: [] });
    server.close();
  }
});

test('composeInProgress dedupes nothing it should not and caps serialized claims at 10', () => {
  const claims = Array.from({ length: 12 }, (_, i) => ({
    user_id: 100 + i, username: `u${i}`, claimed_at: '2026-06-12T00:00:00Z',
    expires_at: '2026-06-19T00:00:00Z',
  }));
  const ip = composeInProgress([], claims, 7);
  assert.strictEqual(ip.claims.length, 10);
  assert.strictEqual(ip.count, 0);
  assert.deepStrictEqual(ip.sessions, []);
  // #1112: peopleTotal is the TRUE headcount, uncapped — 12 claimers, not 10.
  assert.strictEqual(ip.peopleTotal, 12);
  // Null when neither sessions nor claims exist.
  assert.strictEqual(composeInProgress([], [], 7), null);
});

// #1112: `users` used to `break` at three, so a five-person issue reported
// "In progress · 3" and there was no way to tell it from a real three. The
// display list is capped at five; the truth rides on peopleTotal.
test('composeInProgress reports the true headcount and caps only the display list', () => {
  const sess = Array.from({ length: 7 }, (_, i) => ({
    id: 500 + i, user_id: 200 + i, username: `w${i}`, status: 'active',
    shared_at: null, last_activity_at: `2026-06-${12 + i}T00:00:00Z`,
    created_at: '2026-06-01T00:00:00Z',
  }));
  const ip = composeInProgress(sess, [
    { user_id: 900, username: 'claimer', claimed_at: '2026-06-12T00:00:00Z', expires_at: '2026-06-19T00:00:00Z' },
  ], 7);
  assert.strictEqual(ip.count, 7);
  assert.strictEqual(ip.users.length, 5, 'display list capped at five');
  assert.strictEqual(ip.peopleTotal, 8, 'seven session owners plus one claimer');
  // Session detail is most-recent-first and capped at five.
  assert.strictEqual(ip.sessions.length, 5);
  assert.deepStrictEqual(ip.sessions.map((s) => s.username), ['w6', 'w5', 'w4', 'w3', 'w2']);
  assert.strictEqual(ip.sessions[0].lastActivityAt, '2026-06-18T00:00:00Z');
  // A repeated owner is one person in both lists.
  const dup = composeInProgress([
    { id: 1, user_id: 5, username: 'solo', status: 'active', shared_at: null, last_activity_at: '2026-06-12T00:00:00Z', created_at: null },
    { id: 2, user_id: 5, username: 'solo', status: 'paused', shared_at: null, last_activity_at: '2026-06-11T00:00:00Z', created_at: null },
  ], [], 7);
  assert.deepStrictEqual(dup.users, ['solo']);
  assert.strictEqual(dup.peopleTotal, 1);
  assert.strictEqual(dup.sessions.length, 2, 'both sessions are reported even though it is one person');
  assert.deepStrictEqual(dup.sessions.map((s) => s.status), ['active', 'paused']);
});

test('staging ?demo=1 seeds in_progress mock states on 900004/900006/900007/900008/900014 only', async () => {
  const server = await startStagingServer();
  try {
    const port = server.address().port;
    const body = await (await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues?demo=1`)).json();
    const byNumber = new Map(body.issues.map((i) => [i.number, i]));

    // 900007: promoted session → the `in_review` state, clickable (synthetic
    // proposal target).
    const p7 = byNumber.get(900007).in_progress;
    assert.strictEqual(p7.count, 1);
    assert.deepStrictEqual(p7.users, ['staging-tester']);
    assert.deepStrictEqual(p7.target, { kind: 'proposal', sessionId: 900007 });
    assert.strictEqual(p7.sessions[0].status, 'promoted');

    // 900006: two active sessions, the most recent one busy → the `working`
    // state in its emerald mid-turn variant. Non-clickable.
    const p6 = byNumber.get(900006).in_progress;
    assert.strictEqual(p6.count, 2);
    assert.deepStrictEqual(p6.users, ['maya-builder', 'staging-tester']);
    assert.strictEqual(p6.target, null);
    assert.strictEqual(p6.peopleTotal, 2);
    assert.strictEqual(p6.sessions.length, 2);
    assert.strictEqual(p6.sessions[0].busy, true);
    assert.ok(p6.sessions.every((s) => s.status === 'active'));

    // #1112 900014: a paused session five days old → the `paused` state and
    // the topic head's dated self-clear sentence.
    const p14 = byNumber.get(900014).in_progress;
    assert.strictEqual(p14.count, 1);
    assert.strictEqual(p14.sessions.length, 1);
    assert.strictEqual(p14.sessions[0].status, 'paused');
    assert.strictEqual(p14.sessions[0].busy, false);
    const pausedAgeDays = (Date.now() - Date.parse(p14.sessions[0].lastActivityAt)) / 86400000;
    assert.ok(pausedAgeDays > 4.9 && pausedAgeDays < 5.1, `paused ~5 days ago, got ${pausedAgeDays}`);

    // 900004: two claims incl. the VIEWER's own (mine → Clear button state).
    const p4 = byNumber.get(900004).in_progress;
    assert.strictEqual(p4.mine, true);
    assert.strictEqual(p4.claims.length, 2);
    assert.strictEqual(p4.claims[0].username, 'tester'); // the viewing user
    assert.strictEqual(p4.claims[0].mine, true);
    assert.strictEqual(p4.claims[1].username, 'maya-builder');

    // 900008: someone else's single claim.
    const p8 = byNumber.get(900008).in_progress;
    assert.strictEqual(p8.mine, false);
    assert.strictEqual(p8.claims.length, 1);
    assert.strictEqual(p8.claims[0].username, 'maya-builder');
    assert.strictEqual(byNumber.get(900008).created_by_username, 'tester',
      'the dedicated mock is authored by the actual capture viewer, not its synthetic GitHub login');

    // The kanban-demo anchors and live issues stay untouched.
    for (const n of [900001, 900002, 900009, 1, 2, 3, 4, 5]) {
      assert.strictEqual(byNumber.get(n).in_progress, null, `#${n} has no in_progress`);
    }
  } finally {
    server.close();
  }
});

test('staging does not clobber real in_progress data on a mock number', async () => {
  poolQueryHandler = async (sql) => {
    if (/UNNEST\(cs\.linked_issues\)/.test(String(sql))) {
      return {
        rows: [{
          n: 900007, id: 888, user_id: 7, status: 'active', shared_at: null,
          last_activity_at: '2026-06-12T00:00:00Z', created_at: '2026-06-11T00:00:00Z',
          username: 'tester',
        }],
      };
    }
    return { rows: [] };
  };
  const server = await startStagingServer();
  try {
    const port = server.address().port;
    const body = await (await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues?demo=1`)).json();
    const ip = body.issues.find((i) => i.number === 900007).in_progress;
    assert.strictEqual(ip.count, 1);
    assert.deepStrictEqual(ip.target, { kind: 'session-own', sessionId: 888 });
  } finally {
    poolQueryHandler = async () => ({ rows: [] });
    server.close();
  }
});

test('production never synthesizes in_progress state', async () => {
  const server = await startServer();
  try {
    const port = server.address().port;
    const body = await (await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues?demo=1`)).json();
    for (const issue of body.issues) {
      assert.strictEqual(issue.in_progress, null);
    }
  } finally {
    server.close();
  }
});

// ── #2261: a failed read ─────────────────────────────────────────────────
// #2261 served the last list, flagged `stale`, when GitHub refused the
// refetch behind an expired entry. That cache is gone with the move to rows:
// the board is a query, with no list kept to fall back on, so a failed read
// is an empty board that says why, and the next read is the store's answer.
test('a failed board read is an empty list with a note, never a stale one', async () => {
  const requests = require('../src/services/requests');
  const listOpen = requests.listOpen;
  requests.listOpen = async () => { throw new Error('connection refused'); };
  const server = await startServer();
  try {
    const port = server.address().port;
    let res = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues`);
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.deepStrictEqual(body.issues, []);
    assert.strictEqual(body.note, 'fetch failed');
    assert.ok(!('stale' in body), 'nothing is served stale');

    requests.listOpen = listOpen;
    res = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues`);
    const again = await res.json();
    assert.strictEqual(again.issues.length, 5, 'the next read is the store again');
    assert.ok(!('note' in again));
  } finally {
    requests.listOpen = listOpen;
    server.close();
  }
});

// ── #2365: GET /api/apps/:slug/github-issues/:number ────────────────────
//
// The list above is OPEN issues only, so the issue a merged proposal closed
// — which that proposal still links to — had no page. This route resolves
// one issue, open or closed, through github.fetchPublicIssue, in the list's
// row shape. #142 is a closed request in the store (CLOSED_142 above), so
// the board never lists it and only this route can return it.

test('single-issue endpoint returns a CLOSED issue in the list row shape', async () => {
  const mark = store.reads.length;
  poolQueryHandler = async (sql) => {
    const s = String(sql);
    if (/FROM issue_bounties/.test(s)) return { rows: [{ cnt: 2, mine: true }] };
    if (/FROM chat_messages/.test(s)) return { rows: [{ cnt: 3, last_at: '2026-06-10T00:00:00Z' }] };
    return { rows: [] };
  };
  const server = await startServer();
  try {
    const port = server.address().port;
    const res = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues/142`);
    assert.strictEqual(res.status, 200);
    const { issue } = await res.json();
    assert.ok(readsSince(mark, 'getOne').some((r) => r.number === 142), 'the store was asked for it');
    assert.strictEqual(issue.number, 142);
    assert.strictEqual(issue.state, 'closed');
    assert.strictEqual(issue.closedAt, '2026-06-09T00:00:00Z');
    assert.strictEqual(issue.title, 'Toggle resets after refresh');
    // Enriched the way the list enriches a row.
    assert.strictEqual(issue.created_by_username, 'reporter', 'the Source line names the creator, never the bot');
    assert.strictEqual(issue.bounty_count, 2);
    assert.strictEqual(issue.my_bounty, true);
    assert.strictEqual(issue.chatCount, 3);
    assert.strictEqual(issue.lastMessageAt, '2026-06-10T00:00:00Z');
    assert.ok(!('headless' in issue), 'no headless run rides on a row any more');
    assert.strictEqual(issue.in_progress, null);
    assert.ok(issue.priority && 'top' in issue.priority, 'attribute summary rides along');
  } finally {
    poolQueryHandler = async () => ({ rows: [] });
    clearThreads();
    server.close();
  }
});

test('single-issue endpoint 404s on a missing issue and on a pull request number', async () => {
  const server = await startServer();
  try {
    const port = server.address().port;
    let res = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues/143`);
    assert.strictEqual(res.status, 404);
    assert.ok((await res.json()).error);

    res = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues/144`);
    assert.strictEqual(res.status, 404, 'a PR is not an issue');
  } finally {
    clearThreads();
    server.close();
  }
});

test('single-issue endpoint is view-gated and validates the number before reading the store', async () => {
  const mark = store.reads.length;
  const calls = { get length() { return readsSince(mark, 'getOne').length; } };
  const server = await startServer();
  const prev = appAccess.getAppForUser;
  try {
    const port = server.address().port;
    let level = null;
    appAccess.getAppForUser = async (_pool, _slug, _user, lvl) => { level = lvl; return null; };
    let res = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues/142`);
    assert.strictEqual(res.status, 404);
    assert.strictEqual(level, 'view');
    assert.strictEqual(calls.length, 0, 'an inaccessible app never reads the store');

    appAccess.getAppForUser = prev;
    for (const bad of ['0', 'abc', '12x']) {
      res = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues/${bad}`);
      assert.strictEqual(res.status, 400, `rejects ${bad}`);
    }
    assert.strictEqual(calls.length, 0);
  } finally {
    appAccess.getAppForUser = prev;
    clearThreads();
    server.close();
  }
});

test('staging demo mode serves a MOCK issue by number without the live round trip', async () => {
  const mark = store.reads.length;
  const calls = { get length() { return readsSince(mark, 'getOne').length; } };
  const server = await startStagingServer();
  try {
    const port = server.address().port;
    let res = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues/900008?demo=1`);
    assert.strictEqual(res.status, 200);
    const { issue } = await res.json();
    assert.strictEqual(issue.number, 900008);
    assert.strictEqual(issue.state, 'open');
    assert.strictEqual(calls.length, 0, 'no live read for a number no real issue has');

    // Without ?demo=1 the live read goes first, and the mock backs its miss.
    res = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues/900008`);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(calls.length, 1);

    // A number that is neither real nor a mock is still a 404.
    res = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues/424242?demo=1`);
    assert.strictEqual(res.status, 404);
  } finally {
    clearThreads();
    server.close();
  }
});

// ── #2431: the route ships the proposal that closed the issue ────────────
//
// The resolution rules are pinned in tests/issue-proposal-ref.test.js. This
// is the wiring: both issue routes have to carry `addressed_by`, because the
// topic page of a CLOSED issue renders from the single-issue payload and the
// page of an OPEN one renders from the list.

// #4244: a closed issue no merged change closed says whether a vote or an
// admin closed it, read off the applied close_issue row's audit payload.
test('a closed issue carries closed_via from the applied close_issue row', async () => {
  let appliedBy = 'group-vote';
  let closeParams = null;
  poolQueryHandler = async (sql, params) => {
    const s = String(sql);
    if (/kind = 'close_issue' AND status = 'closed'/.test(s)) {
      closeParams = params;
      return { rows: appliedBy ? [{ applied_by: appliedBy }] : [] };
    }
    return { rows: [] };
  };
  const server = await startServer();
  try {
    const port = server.address().port;
    const read = async () => (await (await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues/142`)).json()).issue;
    assert.strictEqual((await read()).closed_via, 'vote');
    assert.strictEqual(closeParams[1], 142);
    appliedBy = 'admin:evan';
    assert.strictEqual((await read()).closed_via, 'admin');
    appliedBy = null;
    assert.strictEqual((await read()).closed_via, null, 'closed with no vote: says nothing');
  } finally {
    poolQueryHandler = async () => ({ rows: [] });
    clearThreads();
    server.close();
  }
});

test('#4244: staging serves two closed mock requests by address only, never on the board', async () => {
  const staging = await startStagingServer();
  try {
    const port = staging.address().port;
    const list = await (await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues?demo=1`)).json();
    assert.ok(!list.issues.some((i) => i.number === 900031 || i.number === 900032), 'the board lists open requests');
    const read = async (n) => (await (await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues/${n}?demo=1`)).json()).issue;
    const merged = await read(900031);
    assert.strictEqual(merged.state, 'closed');
    assert.ok(merged.closedAt);
    assert.strictEqual(merged.addressed_by.state, 'merged');
    assert.strictEqual(merged.addressed_by.prNumber, 10);
    assert.strictEqual(merged.mockAddressedBy, undefined, 'the fixture field stays server-side');
    const voted = await read(900032);
    assert.strictEqual(voted.state, 'closed');
    assert.strictEqual(voted.addressed_by, null);
    assert.strictEqual(voted.closed_via, 'vote');
    assert.strictEqual(voted.mockClosedVia, undefined);
  } finally {
    staging.close();
  }
  const prod = await startServer();
  try {
    const res = await realFetch(`http://127.0.0.1:${prod.address().port}/api/apps/demo/github-issues/900031?demo=1`);
    assert.strictEqual(res.status, 404, 'production has no mocks');
  } finally {
    prod.close();
  }
});

test('both issue routes carry addressed_by, resolved in one extra query', async () => {
  let sessionReads = 0;
  poolQueryHandler = async (sql) => {
    const s = String(sql);
    if (/linked_issues && /.test(s)) {
      sessionReads += 1;
      return { rows: [{
        id: 5001, status: 'merged', user_id: 9, shared_at: null,
        pr_number: 2431, pr_url: 'https://github.com/o/r/pull/2431',
        linked_issues: [142, 1], created_from_issue_number: null,
        last_activity_at: '2026-09-10T00:00:00Z', created_at: '2026-09-01T00:00:00Z',
        title: 'A closed issue says which proposal closed it',
      }] };
    }
    return { rows: [] };
  };
  const server = await startServer();
  try {
    const port = server.address().port;
    const one = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues/142`);
    assert.strictEqual(one.status, 200);
    const { issue } = await one.json();
    assert.deepStrictEqual(issue.addressed_by, {
      sessionId: 5001,
      state: 'merged',
      prNumber: 2431,
      prUrl: 'https://github.com/o/r/pull/2431',
      title: 'A closed issue says which proposal closed it',
    });

    // The list resolves every number it carries in the SAME one query — the
    // reference must never cost a read per card.
    sessionReads = 0;
    const list = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues`);
    assert.strictEqual(list.status, 200);
    const body = await list.json();
    assert.strictEqual(sessionReads, 1, 'one read for the whole board');
    const byNumber = new Map(body.issues.map((i) => [i.number, i]));
    assert.strictEqual(byNumber.get(1).addressed_by.sessionId, 5001);
    assert.strictEqual(byNumber.get(2).addressed_by, null, 'an unlinked issue says nothing');
  } finally {
    poolQueryHandler = async () => ({ rows: [] });
    clearThreads();
    server.close();
  }
});

// T2.5 (19 Nov 2026): a change a request is in review with carries its own
// stored work state (services/work-state.js forChanges), so the Workshop
// says where it stands rather than "Waiting for votes" for every promoted
// or merging change. Only what any viewer may read; no row is made here.
test('T2.5: in_progress carries the stored row of each change in review', async () => {
  const { reviewWorkBySession } = require('../src/routes/issues');
  const asked = [];
  const pool = {
    query: async (sql, params) => {
      asked.push({ sql, params });
      return {
        rows: [{
          app_id: 3, slug: 'demo', app_name: 'Demo', item_kind: 'change', item_ref: 41, issue_number: null, session_id: 41,
          stage: 'checking', why: null, reason: null, line: { code: 'shots' }, whose_move: 'bot', requester_id: 9,
          since: null, updated_at: null, vote_open: false, lead_change_id: null, standing: { asks: { question: { messageId: 5 } } },
        }],
      };
    },
  };
  const rows = [
    { id: 41, status: 'promoted', user_id: 9, username: 'maya' },
    { id: 42, status: 'active', user_id: 9, username: 'maya' },
  ];
  const work = await reviewWorkBySession(pool, rows);
  assert.equal(asked.length, 1, 'one read');
  assert.deepStrictEqual(asked[0].params[0], [41], 'only the changes in review');
  assert.doesNotMatch(asked[0].sql, /INSERT/i);
  const w = work.get(41);
  assert.equal(w.stage, 'checking');
  assert.equal(w.voteOpen, false);
  assert.equal(w.words.stage.id, 'core:work.stage.shots');
  assert.equal(w.asks, undefined, 'nothing of its requester\'s');
  assert.equal(w.requesterId, undefined);
  const ip = composeInProgress(rows, [], 7, work);
  const s41 = ip.sessions.find((s) => s.sessionId === 41);
  const s42 = ip.sessions.find((s) => s.sessionId === 42);
  assert.equal(s41.work.stage, 'checking');
  assert.equal(s42.work, undefined, 'a change still being built carries none');
  // A read that fails is no row.
  const broken = await reviewWorkBySession({ query: async () => { throw new Error('down'); } }, rows);
  assert.equal(broken.size, 0);
  assert.equal((await reviewWorkBySession(pool, [{ id: 42, status: 'active' }])).size, 0);
});

// #7160 — the closed board, and what a closed request's read adds.
test('#7160: ?state=closed lists closed requests on their own', async () => {
  const server = await startServer();
  try {
    const port = server.address().port;
    const res = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues?state=closed`);
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.ok(Array.isArray(body.issues));
    assert.strictEqual(body.truncatedList, false);
    assert.ok(body.issues.length >= 1);
    assert.ok(body.issues.every((i) => i.state === 'closed'), 'only closed requests');
    assert.ok(body.issues.some((i) => i.number === 142));
    // None of the open board's composition rides along.
    assert.ok(!('in_progress' in body.issues[0]));
    assert.ok(!('bot' in body.issues[0]));
  } finally {
    server.close();
  }
});

test('#7160: a closed request read names who closed it and why', async () => {
  const previous = poolQueryHandler;
  poolQueryHandler = async (sql) => {
    if (/FROM requests r LEFT JOIN users/.test(String(sql))) {
      return { rows: [{ state_reason: 'not_planned', username: 'tester' }] };
    }
    return { rows: [] };
  };
  const server = await startServer();
  try {
    const port = server.address().port;
    const res = await realFetch(`http://127.0.0.1:${port}/api/apps/demo/github-issues/142`);
    assert.strictEqual(res.status, 200);
    const { issue } = await res.json();
    assert.strictEqual(issue.closed_by_username, 'tester');
    assert.strictEqual(issue.state_reason, 'not_planned');
  } finally {
    poolQueryHandler = previous;
    server.close();
  }
});
