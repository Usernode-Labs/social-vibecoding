'use strict';
const { dmStream } = require('./lib/bot-dm-stream');

// The before & after shots demo states (src/services/shots-demo-states.js)
// against the REAL schema in two throwaway PostgreSQL databases, named as a
// shots pair's base and head are. Pinned here: every state goes into both
// copies or neither (a column one side lacks, or a state that fails on one
// side, leaves it out of both); a second install finds nothing to add; and
// each state reads back through the platform's own code the way its screen
// needs it. Skipped when no server is reachable, and required when
// TEST_DATABASE_URL is set, the same contract as tests/communities-postgres.test.js.

const test = require('node:test');
const { after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const { Pool } = require('pg');
const dbManager = require('../src/services/db-manager');
const shotsFixtures = require('../src/services/shots-fixtures');
const demoStates = require('../src/services/shots-demo-states');
const readyStates = require('../src/services/shots-ready-states');
const friends = require('../src/services/friends');
const { loadOnboarding } = require('../src/services/topochain/challenge-onboarding');
const { loadCadence } = require('../src/services/topochain/challenge-scorer');
const { TEMPLATE_JOIN_COLUMNS_SQL, buildChallengeListItem } = require('../src/routes/topochain/challenge-view');
const { attachForkLineage, accessFlags } = require('../src/routes/apps');
const suggestBack = require('../src/services/suggest-back');
const appAllowance = require('../src/services/app-allowance');
const { listPublicApps } = require('../src/services/public-app-directory');
const conversations = require('../src/services/conversations');
const botActivity = require('../src/services/homeroom-bot-activity');
const mayor = require('../src/services/homeroom-bot-mayor');
const { currentVotePredicateSql } = require('../src/services/pr-vote-revision');
const { composeInProgress } = require('../src/routes/issues');
const { needsFeedFor } = require('../src/routes/workshop-overview');
const { resolveIssueProposalRefs } = require('../src/services/issue-proposal-ref');
const notificationsSvc = require('../src/services/notifications');
const liveDrafts = require('../src/services/live-drafts');
const { botRequestedBySql } = require('../src/services/bot-requested-by');
const limits = require('../src/services/limits');
const express = require('express');
const path = require('node:path');
const vm = require('node:vm');
const { tapsNow } = require('./lib/bot-replies');

// app-view.js as the browser runs it, signed in as `user`, for a request's
// chip and buttons (the harness tests/issue-inprogress-render.test.js uses).
function loadAppView(user) {
  const sandbox = {
    console,
    relTime: () => 'just now',
    // The language runtime's global, as the shell publishes it.
    PlatformI18n: require('./lib/platform-i18n').englishPlatformI18n(),
    App: { user, switchTab: () => {} },
    Kudos: { renderButton: () => '', attach: () => {} },
    ConfirmModal: { show: async () => true },
    document: {
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => ({ forEach: () => {} }),
      addEventListener: () => {},
      createElement: () => ({ style: {}, classList: { add: () => {}, remove: () => {} } }),
      body: { appendChild: () => {} },
    },
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    alert: () => {},
    setTimeout, clearTimeout, setInterval, clearInterval,
    addEventListener: () => {},
    localStorage: { getItem: () => null, setItem: () => {} },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app-view.js'), 'utf8');
  vm.runInContext(`${source}\n;globalThis.__AppView = AppView;`, sandbox);
  const AppView = sandbox.__AppView;
  AppView._ghIssuesMeta = { myRemaining: 5 };
  AppView.appData = { slug: SLUG, can_collaborate: true };
  return AppView;
}

// The public standings routes (routes/topochain/public.js), served from one
// copy: they read their pool from db/pool when they load, so they are loaded
// afresh with this one. Resolves the address to fetch from. With the pair, its
// one closer is recorded on the pair so the server is shut before the copies
// are dropped; t.after stays as a fallback.
async function serveStandings(t, pool, pair) {
  const poolModule = require('../src/db/pool');
  const original = poolModule.getPool;
  poolModule.getPool = () => pool;
  let router;
  try {
    for (const file of ['../src/routes/topochain/public', '../src/middleware/topochain-auth']) {
      delete require.cache[require.resolve(file)];
    }
    // #5807: with a secret, as a deployment has, so rows carry `row_ref`.
    router = require('../src/routes/topochain/public').topochainPublicRoutes({
      sessionSecret: 'shots-demo-row-ref-secret',
    });
  } finally {
    poolModule.getPool = original;
  }
  const app = express();
  app.use(router);
  const server = await new Promise((resolve) => {
    const started = app.listen(0, '127.0.0.1', () => resolve(started));
  });
  let closed = false;
  const close = () => new Promise((resolve) => {
    if (closed) return resolve();
    closed = true;
    server.closeAllConnections();
    server.close(() => resolve());
  });
  if (pair) pair.closers.push(close);
  t.after(close);
  return `http://127.0.0.1:${server.address().port}`;
}

const DSN = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';
const SLUG = 'usernode-2d5619';

// What a shots copy holds before the demo states: the fixture personas, the
// platform app, the staging seeds' topochain season the challenge states join
// (with the players on its standings) and their fork-lineage source the
// member's remix points at (src/db/migrate.js), beside a newer season of
// production's. No Homeroom bot account, and no chat between the member and
// the bot: the first chat state makes both where a copy has none (a real
// copy's staging seeds open the chat; the test below holds that case).
async function seedCopy(pool) {
  await pool.query(
    `INSERT INTO users (username, password, is_admin, admin_readonly) VALUES
       ('usernode-capture', 'x', FALSE, FALSE),
       ('usernode-capture-admin', 'x', TRUE, TRUE),
       ('staging-demo-general-lin', 'x', FALSE, FALSE),
       ('staging-demo-general-ada', 'x', FALSE, FALSE),
       ('staging-demo-user', 'staging-demo-not-a-login', FALSE, FALSE)`
  );
  await pool.query(`INSERT INTO apps (name, slug, status) VALUES ('Homeroom', $1, 'running')`, [SLUG]);
  await pool.query(
    `INSERT INTO apps (name, slug, status, view_visibility, created_by)
     SELECT 'Staging demo forkable app', 'staging-demo-forkable', 'running', 'public', id
       FROM users WHERE username = 'staging-demo-user'`
  );
  await pool.query(
    `INSERT INTO seasons (id, name, starts_at, ends_at, is_active, internal, display_order) VALUES
       (77, 'Pre Season 2', NOW() - INTERVAL '10 days', NOW() + INTERVAL '50 days', TRUE, FALSE, 1),
       (900500, 'Staging Demo Season (topochain)', NOW() - INTERVAL '60 days', NOW() + INTERVAL '30 days', TRUE, FALSE, 2)`
  );
  await pool.query(
    `INSERT INTO season_events (id, season_id, name, starts_at, ends_at, scoring_formula, is_active, internal, type)
     VALUES (900501, 900500, 'Staging Demo Event (season standings)', NOW() - INTERVAL '1 hour',
             NOW() + INTERVAL '30 days', '{"metrics": [], "offchain_weight": 1}'::jsonb, TRUE, FALSE, 'season')`
  );
  await pool.query(
    `INSERT INTO challenge_templates (id, category, goal, task, reward) VALUES
       (900500, 'bug', 'Report a reproducible bug', 'Report it.', '250 points'),
       (900501, 'onchain', 'Send your first testnet transaction', 'Send one.', '100 points'),
       (900502, 'social', 'Share the season announcement', 'Share it.', '50 points')`
  );
  await pool.query(
    `INSERT INTO challenges (id, season_event_id, challenge_template_id, enabled, completed, display_order) VALUES
       (900505, 900501, 900500, TRUE, TRUE, 1),
       (900506, 900501, 900501, TRUE, TRUE, 2),
       (900507, 900501, 900502, TRUE, FALSE, 3)`
  );
  // The seeds' topochain players on the season's standings, with an email
  // and no Discord handle: participant 5 entered for the standings event,
  // the rest for the whole season. The standings state leaves 3 alone.
  for (const n of [2, 3, 5, 6]) {
    const { rows: [player] } = await pool.query(
      'INSERT INTO users (username, password, email) VALUES ($1, \'x\', $2) RETURNING id',
      [`staging-demo-topochain-participant-${n}`, `staging-demo-topochain-${n}@example.invalid`]
    );
    await pool.query(
      'INSERT INTO user_enrollments (user_id, season_id, season_event_id) VALUES ($1, 900500, $2)',
      [player.id, n === 5 ? 900501 : null]
    );
    await pool.query(
      `INSERT INTO leaderboard_snapshots (season_event_id, user_id, rank, total_points, snapshot_at, season_id)
       VALUES (900501, $1, 1, $2, NOW(), 900500)`,
      [player.id, 1000 - n * 100]
    );
  }
}

// The generated schema is big, so it is loaded once per run into a template
// database, and the file's one pair of copies is made from it. Only the schema
// goes in: seedCopy and ensureFullAdminIdentity stay per copy, because the full
// admin identity depends on the copy's run and side.
//
// The pair is made ONCE and reset between tests, rather than created and
// dropped by each test. DROP DATABASE forces Postgres checkpoint work, and six
// pairs of a schema-sized database can take this file past the test runner's
// 180-second limit on a loaded server (that timeout is what brought the check
// here twice before). Rebuilding the two copies' schemas in place restores
// exactly what a fresh copy from the template holds, at a fraction of the cost.
// A pool that waits for a free connection forever never reaches its statement
// timeout: node-postgres starts that only once a query has a client. Bound the
// wait too, so a busy server fails the step in seconds and names it.
const CONNECT = { connectionTimeoutMillis: 10_000 };
const TIMEOUTS = { statement_timeout: 30_000, query_timeout: 30_000 };

// Race a promise against a timer, so a wait with no timeout of its own
// (closing a pool, a setup step) fails with what it was waiting on. The timer
// is unref'd and cleared, so it never holds the process open.
function within(promise, ms, label) {
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} took over ${ms}ms`)), ms);
    timer.unref();
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}
let template = null;
let templateReady = null;
let pairReady = null;
let pairUsed = false;

function ensureTemplate() {
  if (!templateReady) {
    // Bounded inside the memo, so a timeout rejects templateReady itself and
    // every later test fails at once with the same message instead of each
    // waiting its own minute.
    templateReady = within((async () => {
      template = `sdst_${crypto.randomBytes(8).toString('hex')}_tpl`;
      const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2000, max: 1, ...TIMEOUTS });
      try {
        await admin.query(`CREATE DATABASE ${template}`);
      } finally {
        await admin.end();
      }
      const url = new URL(DSN); url.pathname = `/${template}`;
      // Ended before any copy is made: PostgreSQL will not use a template
      // that still has a connection open.
      const pool = new Pool({ connectionString: String(url), max: 1, ...CONNECT, ...TIMEOUTS });
      try {
        await pool.query(fs.readFileSync(require.resolve('../src/db/schema.sql'), 'utf8'));
      } finally {
        try {
          await within(pool.end(), 10_000, 'closing the schema template pool');
        } catch (err) {
          console.error(`shots-demo-states: ${err.message}`);
        }
      }
    })(), 60_000, 'building the schema template');
  }
  return templateReady;
}

// Close anything still connected, then drop. Both are bounded, so teardown
// cannot hold the file open.
async function dropCopy(admin, name, t) {
  try {
    await admin.query(
      'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
      [name]
    );
    await admin.query(`DROP DATABASE IF EXISTS ${name}`);
  } catch (err) {
    t.diagnostic(`could not drop ${name}: ${err.message}`);
  }
}

// What a fresh copy from the template holds, written into a copy that is being
// reused: the seed personas and the full admin identity.
async function seedSide({ pool, input }) {
  await seedCopy(pool);
  await shotsFixtures.ensureFullAdminIdentity(input);
}

// Put a reused copy back to a fresh one: drop what the last test wrote, put the
// schema back, and seed it exactly as a new copy is seeded.
async function resetSide(side) {
  await side.pool.query('DROP SCHEMA public CASCADE');
  await side.pool.query('CREATE SCHEMA public');
  await side.pool.query(fs.readFileSync(require.resolve('../src/db/schema.sql'), 'utf8'));
  await seedSide(side);
}

// The file's one pair of copies, made once from the template. Memoized,
// including its failure (a template that could not be built is not rebuilt for
// every test), so a busy server costs one bounded wait, not six.
function makePairOnce() {
  if (pairReady) return pairReady;
  pairReady = (async () => {
    const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2000, max: 2, ...TIMEOUTS });
    try { await admin.query('SELECT 1'); } catch (err) {
      await admin.end();
      if (process.env.TEST_DATABASE_URL) throw err;
      return null;
    }
    try {
      await ensureTemplate();
    } catch (err) {
      await admin.end();
      throw err;
    }
    const runId = crypto.randomBytes(16).toString('hex');
    const sides = {};
    const closers = [];
    Object.defineProperty(sides, 'closers', { value: closers, enumerable: false });
    Object.defineProperty(sides, 'admin', { value: admin, enumerable: false });
    for (const side of ['base', 'head']) {
      const name = dbManager.shotsDbName(SLUG, runId, side);
      await admin.query(`CREATE DATABASE ${name} TEMPLATE ${template}`);
      const url = new URL(DSN); url.pathname = `/${name}`;
      const pool = new Pool({ connectionString: String(url), max: 4, ...CONNECT, ...TIMEOUTS });
      const input = { databaseUrl: String(url), slug: SLUG, runId, side, selfAppSlug: SLUG };
      sides[side] = { name, pool, input };
      await within(seedSide(sides[side]), 30_000, `seeding ${name}`);
    }
    return sides;
  })();
  return pairReady;
}

async function pairOfCopies(t) {
  const copies = await makePairOnce();
  if (!copies) {
    t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check');
    return null;
  }
  // The first test takes the pair as it was made; every later one starts from
  // the same fresh state by rebuilding both copies' schemas in place.
  if (pairUsed) {
    // One side at a time: DROP SCHEMA … CASCADE takes a lock on every object
    // it removes, and two of these in flight at once can exhaust the server's
    // lock table ("out of shared memory"). Serial keeps each transaction well
    // inside it.
    await within((async () => {
      await resetSide(copies.base);
      await resetSide(copies.head);
    })(), 120_000, 'resetting the shots copies');
  }
  pairUsed = true;
  copies.closers.length = 0;
  t.after(async () => {
    for (const close of copies.closers) {
      try { await close(); } catch (err) { t.diagnostic(`could not close a server: ${err.message}`); }
    }
  });
  return copies;
}

// The pair and the template go once, at the end of the file, even when a test
// failed. The pair's databases are dropped here rather than by each test: that
// is the expensive step, and paying it once keeps the file inside its limit.
after(async () => {
  if (pairReady) {
    const copies = await pairReady.catch(() => null);
    const diag = { diagnostic: (msg) => console.error(`shots-demo-states: ${msg}`) };
    if (copies) {
      for (const close of copies.closers) {
        try { await close(); } catch (err) { console.error(`shots-demo-states: could not close a server: ${err.message}`); }
      }
      for (const { pool, name } of Object.values(copies)) {
        try {
          await within(pool.end(), 10_000, `closing ${name}`);
        } catch (err) {
          console.error(`shots-demo-states: ${err.message}`);
        }
        await dropCopy(copies.admin, name, diag);
      }
      try {
        await within(copies.admin.end(), 10_000, 'closing the pair admin pool');
      } catch (err) {
        console.error(`shots-demo-states: ${err.message}`);
      }
    }
  }
  if (!templateReady) return;
  await templateReady.catch(() => {});
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2000, max: 1, ...TIMEOUTS });
  try {
    await admin.query(
      'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
      [template]
    );
    await admin.query(`DROP DATABASE IF EXISTS ${template}`);
  } catch (err) {
    console.error(`shots-demo-states: could not drop ${template}: ${err.message}`);
  } finally {
    try {
      await within(admin.end(), 10_000, 'closing the template admin pool');
    } catch (err) {
      console.error(`shots-demo-states: ${err.message}`);
    }
  }
});

test('demo states go into both shots copies or neither, once', { timeout: 180000 }, async (t) => {
  const copies = await pairOfCopies(t);
  if (!copies) return;
  const { base, head } = copies;

  assert.deepEqual(await demoStates.inspectDemoStates(base.input), demoStates.STATE_IDS,
    'a copy with the staging seeds can hold every state');
  // A revision whose schema lacks what a state writes cannot hold it, nor
  // one that does not know the kind of row a state writes: the voted-live
  // bell row's kind is in each revision's own push categories.
  await head.pool.query('DROP TABLE friendships CASCADE');
  await head.pool.query(`DELETE FROM mobile_push_kind_categories WHERE kind = 'voted_change_merged'`);
  const headReady = await demoStates.inspectDemoStates(head.input);
  assert.ok(!headReady.includes('shots-demo-member-friend-request-v1'));
  assert.ok(!headReady.includes('shots-demo-member-voted-change-live-v1'));
  const both = demoStates.STATE_IDS.filter((id) => headReady.includes(id));
  assert.equal(both.length, demoStates.STATE_IDS.length - 2);

  // A state that fails on one side while being written is left out of both.
  await head.pool.query(
    `ALTER TABLE homeroom_bot_runs ADD CONSTRAINT head_refuses_fixture CHECK (build_branch NOT LIKE '%shots-fixture%')`);
  const result = await demoStates.installDemoStates({ base: base.input, head: head.input }, both);
  assert.deepEqual(result.skipped.map((state) => state.id), ['shots-demo-homeroom-bot-verdict-v1']);
  assert.deepEqual(result.installed.map((state) => state.id),
    both.filter((id) => id !== 'shots-demo-homeroom-bot-verdict-v1'));
  // The verdict's run is the one with a build; the other states' runs have none.
  for (const { pool } of [base, head]) {
    assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM homeroom_bot_runs WHERE build_branch IS NOT NULL'))
      .rows[0].n, 0);
  }
  assert.equal((await base.pool.query('SELECT COUNT(*)::int AS n FROM friendships')).rows[0].n, 0,
    'base could hold the friend request; head could not, so neither has it');
  assert.equal((await base.pool.query(`SELECT COUNT(*)::int AS n FROM notifications WHERE kind = 'voted_change_merged'`)).rows[0].n, 0,
    'nor the bell row head does not know');
  // Homeroom bot's rings are a kind both know: the same three on each side.
  const rings = async (pool) => (await pool.query(
    `SELECT detail, read_at IS NOT NULL AS read FROM notifications WHERE kind = 'build_needs_you' ORDER BY created_at DESC`)).rows;
  assert.equal((await rings(base.pool)).length, 3);
  assert.deepEqual(await rings(base.pool), await rings(head.pool));
  assert.ok((await rings(base.pool)).every((row) => row.read), 'read: the bell\'s count stays as it was');

  // The same rows on both sides, and nothing left to add a second time.
  const shape = async (pool) => (await pool.query(
    `SELECT (SELECT array_agg(id ORDER BY id) FROM chat_sessions) AS changes,
            (SELECT array_agg(id ORDER BY id) FROM challenges) AS challenges,
            (SELECT array_agg(measure ORDER BY measure) FROM challenge_scoring_rules) AS rules,
            (SELECT array_agg(slug ORDER BY slug) FROM apps) AS apps,
            (SELECT array_agg(id ORDER BY id) FROM conversations WHERE kind = 'direct') AS chats,
            (SELECT COUNT(*)::int FROM homeroom_bot_dm_messages) AS cards,
            (SELECT COUNT(*)::int FROM user_activities) AS credits,
            (SELECT COUNT(*)::int FROM pr_votes) AS votes`)).rows[0];
  assert.deepEqual(await shape(base.pool), await shape(head.pool));
  // Only what was left out is still free: the friend request and the
  // voted-live row base could hold and head could not, and the verdict head
  // refused.
  assert.deepEqual(await demoStates.inspectDemoStates(base.input),
    ['shots-demo-homeroom-bot-verdict-v1', 'shots-demo-member-friend-request-v1',
      'shots-demo-member-voted-change-live-v1']);
  assert.deepEqual(await demoStates.inspectDemoStates(head.input), ['shots-demo-homeroom-bot-verdict-v1']);

  // Every row is in the reserved block or marked as the fixture's.
  const [low, high] = demoStates.RESERVED_RANGE;
  for (const table of ['chat_sessions', 'challenges', 'challenge_templates', 'apps', 'conversations']) {
    const { rows } = await base.pool.query(`SELECT id FROM ${table} WHERE id >= 990000`);
    assert.ok(rows.every((row) => Number(row.id) >= low && Number(row.id) <= high), table);
  }

  // The brief tells the agent who each state is for and where it is.
  for (const state of result.installed) {
    assert.ok(['member', 'read_only_admin', 'full_admin', 'guest'].includes(state.persona), state.id);
    assert.ok(state.shows.length && state.shows.every((item) => item.state && item.path.startsWith('/')), state.id);
  }
});

test('each demo state reads back the way its screen needs it', { timeout: 180000 }, async (t) => {
  const copies = await pairOfCopies(t);
  if (!copies) return;
  const { base, head } = copies;
  const result = await demoStates.installDemoStates({ base: base.input, head: head.input }, demoStates.STATE_IDS);
  assert.deepEqual(result.skipped, []);
  // An author declaring a change is told the same people each is for
  // (shots-ready-states.js) as the brief tells the shots agent.
  const ready = new Map(readyStates.READY_STATES.map((state) => [state.id, state]));
  for (const state of result.installed) {
    assert.deepEqual([...ready.get(state.id).personas], [state.persona, ...(state.alsoFor || [])], state.id);
  }
  const pool = base.pool;
  const ids = Object.fromEntries((await pool.query(
    `SELECT username, id FROM users WHERE username IN
       ('usernode-capture', 'usernode-capture-admin', 'usernode-shots-full-admin', 'staging-demo-general-lin')`))
    .rows.map((row) => [row.username, Number(row.id)]));
  const member = ids['usernode-capture'];

  // A proposal whose only vote is the member's, on an earlier version.
  const { rows: [votes] } = await pool.query(
    `SELECT COUNT(*) FILTER (WHERE ${currentVotePredicateSql('pv', 'cs')})::int AS counted,
            COUNT(*)::int AS cast, MIN(cs.active_users_at_promote) AS at_promote,
            MIN(cs.votes_required) AS required, MIN(cs.status) AS status
       FROM pr_votes pv JOIN chat_sessions cs ON cs.id = pv.session_id
      WHERE cs.id = $1 AND pv.user_id = $2`,
    [demoStates.IDS.proposal, member]
  );
  assert.deepEqual(votes, { counted: 0, cast: 1, at_promote: 1, required: null, status: 'promoted' });
  const { rows: tail } = await pool.query(
    `SELECT msg_type FROM chat_messages WHERE thread_type = 'session' AND thread_ref = $1`, [demoStates.IDS.proposal]);
  assert.deepEqual(tail.map((row) => row.msg_type), ['vote']);

  // A proposal of the member's to make the app private, flagged as the
  // platform flags one, whose only Yes is its author's.
  const { rows: [visibility] } = await pool.query(
    `SELECT cs.user_id, cs.status, cs.branch_name, cs.requires_explicit_approval, cs.explicit_approval_reason,
            COUNT(pv.*) FILTER (WHERE ${currentVotePredicateSql('pv', 'cs')})::int AS counted
       FROM chat_sessions cs LEFT JOIN pr_votes pv ON pv.session_id = cs.id
      WHERE cs.id = $1
      GROUP BY cs.id`,
    [demoStates.IDS.visibilityProposal]
  );
  assert.deepEqual(visibility, {
    user_id: member, status: 'promoted', branch_name: 'visibility/shots-fixture-990858',
    requires_explicit_approval: true, explicit_approval_reason: 'visibility', counted: 1,
  });

  // A live Ready verdict with its build, on the self app.
  const { rows: [verdict] } = await pool.query(
    `SELECT mode, verdict, build_ok, proposal_session_id FROM homeroom_bot_runs WHERE build_branch IS NOT NULL`);
  assert.deepEqual(verdict, { mode: 'live', verdict: 'ready', build_ok: true, proposal_session_id: demoStates.IDS.proposal });

  // First challenges, finished by every persona, so the group sits at the
  // end; an Always open challenge counted just now.
  for (const persona of ['usernode-capture', 'usernode-capture-admin', 'usernode-shots-full-admin']) {
    const onboarding = await loadOnboarding(pool, ids[persona], { eventId: 900501 });
    assert.deepEqual(onboarding.ids, [...demoStates.IDS.onboardingChallenges], persona);
    assert.deepEqual(onboarding.ids.map((id) => onboarding.progress.get(id).done), [true, true, true], persona);
  }
  const { rows: [rule] } = await pool.query(
    `SELECT r.interval_minutes, r.last_scored_at > NOW() - INTERVAL '1 minute' AS fresh, t.category
       FROM challenge_scoring_rules r JOIN challenges c ON c.id = r.challenge_id
       JOIN challenge_templates t ON t.id = c.challenge_template_id
      WHERE r.measure = 'TRY_APPS'`);
  assert.deepEqual(rule, { interval_minutes: 60, fresh: true, category: 'PERSISTENT' });

  // The fixture season is the newest active one, so "your standing" asks
  // for it; and the member finished the event's open challenge.
  const { rows: [active] } = await pool.query(
    `SELECT id FROM seasons WHERE internal = FALSE AND is_active = TRUE ORDER BY starts_at DESC, id DESC LIMIT 1`);
  assert.equal(Number(active.id), 900500);
  const { rows: [credit] } = await pool.query(
    `SELECT points FROM user_activities WHERE user_id = $1 AND challenge_id = 900507`, [member]);
  assert.equal(Number(credit.points), 50);

  // A friend request to the member, on the profile and not in the bell,
  // whose badge would be on every screen.
  const list = await friends.listFor(pool, member);
  assert.deepEqual(list.incoming.map((person) => person.username), ['staging-demo-general-lin']);

  // This week, read as the Challenges tab reads its event (routes/topochain/
  // public.js): the two weekly challenges and the one scored on sending a
  // proposal, grouped by their cards' label, each open for three more days.
  // Only the proposal one and the Always open one are counted: hourly, and
  // just now, so their cards say when they are next counted.
  const { rows: listed } = await pool.query(
    `SELECT c.id, c.season_event_id, c.challenge_template_id, c.enabled, c.completed,
            c.goal, c.task, c.reward, c.description, c.requirements,
            c.schedule_start, c.schedule_end, c.reward_logic, c.cta_button, c.cta_label, c.cta_link,
            c.metric_type, c.metric_target, c.metric_label,
            ${TEMPLATE_JOIN_COLUMNS_SQL}
       FROM challenges c JOIN challenge_templates ct ON ct.id = c.challenge_template_id
      WHERE c.season_event_id = 900501 AND c.enabled = TRUE
      ORDER BY c.display_order ASC, c.id ASC`);
  const thisWeek = listed.map(buildChallengeListItem).filter((item) => item.card_preview.label === 'WEEKLY');
  assert.deepEqual(thisWeek.map((item) => item.id), [...demoStates.IDS.weeklyChallenges, demoStates.IDS.proposalChallenge]);
  for (const item of thisWeek) {
    const left = new Date(item.effective.schedule_end).getTime() - Date.now();
    assert.ok(new Date(item.effective.schedule_start).getTime() < Date.now(), item.id);
    assert.ok(left > 2 * 86400000 && left <= 3 * 86400000, `${item.id} has three days left`);
    assert.ok(!item.completed && item.enabled, item.id);
  }
  const cadence = await loadCadence(pool, 900501, listed, { defaultMinutes: 10 });
  assert.deepEqual([...cadence.keys()].sort(), [demoStates.IDS.alwaysOpenChallenge, demoStates.IDS.proposalChallenge]);
  const counted = cadence.get(demoStates.IDS.proposalChallenge);
  assert.equal(counted.intervalMinutes, 60);
  assert.ok(Date.now() - counted.lastScoredAt < 60000);
  const { rows: [proposalRule] } = await pool.query(
    `SELECT measure, enabled FROM challenge_scoring_rules WHERE challenge_id = $1`, [demoStates.IDS.proposalChallenge]);
  assert.deepEqual(proposalRule, { measure: 'PROPOSAL_SENT', enabled: true });

  // A remix of the member's: its ⋯ offers them "Suggest this back", read
  // through the app payload's lineage and the dialog's own condition, and
  // the dialog's preview says why a copy cannot send it.
  const { rows: [remix] } = await pool.query('SELECT * FROM apps WHERE slug = $1', ['shots-demo-member-remix']);
  assert.equal(Number(remix.id), demoStates.IDS.memberRemix);
  assert.deepEqual([remix.collab_visibility, remix.view_visibility, remix.self_hosted], ['private', 'private', false]);
  const { rows: [owner] } = await pool.query(
    `SELECT cm.source FROM community_members cm WHERE cm.community_id = $1 AND cm.user_id = $2`,
    [remix.community_id, member]);
  assert.equal(owner.source, 'creator');
  const payload = { ...remix };
  await attachForkLineage(pool, payload);
  const { loadTsx } = require('./lib/render-tsx');
  const { suggestBackTarget } = loadTsx('frontend/src/features/dev-board/suggest-back-dialog.tsx');
  assert.deepEqual(suggestBackTarget(payload, member), { slug: 'staging-demo-forkable', name: 'Staging demo forkable app' });
  assert.equal(suggestBackTarget(payload, ids['usernode-capture-admin']), null, 'only its owner is offered it');
  const suggested = await suggestBack.preview({ pool, user: { id: member, username: 'usernode-capture' }, fork: remix });
  assert.equal(suggested.reason.code, 'lineage_missing');
  assert.equal(suggested.original.slug, 'staging-demo-forkable');

  // A project of the member's with a GitHub repository: App settings' Access
  // section is live on it (can_manage plus a repo_url), where the member's
  // other fixture apps have no repository and show the read-only line. The
  // repository address is well formed but fake, as the visibility-pr route's
  // parse expects one to be.
  const { rows: [accessApp] } = await pool.query('SELECT * FROM apps WHERE slug = $1',
    ['shots-demo-member-walking-club']);
  assert.equal(Number(accessApp.id), demoStates.IDS.accessApp);
  assert.equal(Number(accessApp.created_by), member);
  assert.deepEqual([accessApp.collab_visibility, accessApp.view_visibility, accessApp.self_hosted],
    ['private', 'private', false]);
  assert.match(accessApp.repo_url, /github\.com\/([^/]+)\/([^/]+)/);
  assert.equal(accessFlags(accessApp, { id: member }, true).can_manage, true,
    'its maker can manage it, so App settings opens with the Access section live');
  assert.equal(accessFlags(accessApp, { id: ids['usernode-capture-admin'] }, true).can_manage, false,
    'the read-only admin, with no admin flags, does not manage it');
  const { rows: [collab] } = await pool.query(
    `SELECT status FROM app_collaborators WHERE app_id = $1 AND user_id = $2`,
    [accessApp.id, member]);
  assert.equal(collab.status, 'member');

  // #7137: a public project whose app answers a guest, read through the
  // directory the signed-out project page reads: in the reserved block,
  // public to see, and guest-ready while still asking a visitor with no
  // credential at all to sign in (so its page shows Open).
  const { rows: [guestProject] } = await pool.query(
    'SELECT id, slug, name, view_visibility FROM apps WHERE id = $1', [demoStates.IDS.guestProjectApp]);
  assert.ok(guestProject, 'the guest-ready project is written');
  assert.equal(guestProject.name, '[shots fixture] Puzzle club');
  assert.equal(guestProject.view_visibility, 'public');
  const [reservedLow, reservedHigh] = demoStates.RESERVED_RANGE;
  assert.ok(Number(guestProject.id) >= reservedLow && Number(guestProject.id) <= reservedHigh,
    'its id is in the reserved block');
  const [directoryProject] = await listPublicApps(pool, { slug: guestProject.slug });
  assert.equal(directoryProject.slug, guestProject.slug);
  assert.equal(directoryProject.guest_ready, true, 'a guest can open it');
  assert.equal(directoryProject.requires_login, true,
    'a visitor with no credential at all is still asked to sign in');

  // Room to make projects (PR 4777): the member owns the four projects the
  // states above made, and both the member and the read-only admin have
  // five slots free beside what they own, read through the allowance the
  // make screen and POST /api/apps read. Five free hides the allowance card
  // (app-allowance.tsx allowanceWorthShowing) as for anybody with room.
  const memberRoom = await appAllowance.read(pool, { id: member });
  assert.deepEqual(memberRoom.quota, { used: 4, limit: 9, remaining: 5 });
  assert.equal(memberRoom.canCreateApps, true);
  const adminRoom = await appAllowance.read(pool, { id: ids['usernode-capture-admin'] });
  assert.deepEqual(adminRoom.quota, { used: 0, limit: 5, remaining: 5 });
  assert.equal(adminRoom.canCreateApps, true);
  // A project whose setup stopped (as every one made on a copy does) holds
  // no slot, so making one never uses the room up.
  await pool.query(`UPDATE apps SET status = 'error' WHERE id = $1`, [demoStates.IDS.firstVersionApp]);
  assert.equal((await appAllowance.read(pool, { id: member })).quota.remaining, 6);
  await pool.query(`UPDATE apps SET status = 'running' WHERE id = $1`, [demoStates.IDS.firstVersionApp]);

  // The member's chat with the Homeroom bot, read as the member: its cards
  // through the cards' own reader. Nothing went to the bell.
  const viewer = { id: member, username: 'usernode-capture' };
  const { cards: allCards } = await botActivity.cardsFor(pool, { user: viewer });
  const chats = await conversations.listConversations(pool, viewer);
  const chat = chats.find((conversation) => conversation.id === demoStates.IDS.botConversation);
  assert.equal(chat.homeroomBot, true);
  assert.equal(chat.unreadCount, 0);
  // The rows in the bell are the voted-live state's and the bot's three
  // rings. The voted-live row is stored unread, as merge time writes it;
  // #5487: the bell's list hides it now. The bot's three rings are read.
  const { rows: bellRows } = await pool.query('SELECT kind, read_at FROM notifications ORDER BY id');
  assert.deepEqual(bellRows.map((row) => [row.kind, !!row.read_at]),
    [['voted_change_merged', false], ['build_needs_you', true], ['build_needs_you', true], ['build_needs_you', true]]);

  // In the same chat, the plan for the member's new project,
  // answered with Build it, and the bot's thanks under it: the card Build
  // it moved under the plan, read through the chat's own layout and the
  // cards' reader. Its build waits its turn, so its line is Building it,
  // and the plan carries its state. Under it: the close offer's pair, the
  // drafted request's pair (#4605) and, newest of all, the laid-out answer
  // (#6975).
  // 14 Nov 2026: Main Chat is gone, and what these states say is in threads
  // (the first version's own, and each ask's with its offer under it). Read
  // flat here, every message in the order it was written, so the states'
  // order is still what is pinned; the threads are checked after.
  const whole = async () => {
    const { rows } = await pool.query(
      'SELECT id FROM conversation_messages WHERE conversation_id = $1 AND deleted_at IS NULL ORDER BY id',
      [demoStates.IDS.botConversation]);
    const out = [];
    for (const row of rows) out.push(await conversations.getMessage(pool, viewer, demoStates.IDS.botConversation, row.id));
    return out;
  };
  const messages = await whole();
  const { planLayout, isPlanMessage, planState } = loadTsx('frontend/src/features/messages/bot-plan.tsx');
  const { isThanksMessage, thanksLine } = loadTsx('frontend/src/features/messages/bot-thanks-card.tsx');
  const plan = messages.find(isPlanMessage);
  const thanks = messages.find(isThanksMessage);
  assert.equal(planState(plan.metadata.homeroomBot), 'built');
  assert.equal(plan.metadata.homeroomBot.firstVersion, true);
  assert.equal(thanks.content, botActivity.thanksText('[shots fixture] Book club'));
  assert.equal(thanks.id, messages.at(-11).id, 'under it the close offer\'s pair, the drafted request\'s pair, the laid-out answer and the live draft\'s thread');
  assert.ok(plan.id < thanks.id, 'the plan, then the thanks under it');
  // The plan and its thanks card are replies in the first version's thread
  // now, in that order. Read as the thread shows them (its replies, with no
  // thread above them), the card Build it moved sits under the plan.
  const inThread = messages.filter((m) => m.threadRootId === plan.threadRootId).map((m) => ({ ...m, threadRootId: null }));
  const layout = planLayout(inThread);
  assert.equal(layout.cardOf.get(plan.id), thanks.id);
  assert.ok(!layout.hidden.has(thanks.id));
  const thanksCard = allCards.find((card) => card.messageId === thanks.id);
  assert.equal(thanksCard.links.request, '#app/shots-demo-member-book-club/dev/issues/1');
  assert.deepEqual([thanksCard.state, thanksCard.stage], ['working', 'build_queued']);
  assert.deepEqual(thanksLine(thanksCard), { line: 'building', note: 'usually 10 to 25 min', words: null });
  // The project is the member's, Just you, and has no first-version
  // record, so no Home tile turns a build line for it.
  const { rows: [project] } = await pool.query(
    `SELECT a.created_by, a.view_visibility,
            (SELECT COUNT(*)::int FROM homeroom_bot_first_versions f WHERE f.app_id = a.id) AS first_versions
       FROM apps a WHERE a.id = $1`, [demoStates.IDS.firstVersionApp]);
  assert.deepEqual(project, { created_by: member, view_visibility: 'private', first_versions: 0 });

  // Third to last in the same chat, the bot's offer to open a vote on
  // closing request #900001, quoting the member's message that says it is
  // done, with the words, buttons and open action a live offer has
  // (homeroom-bot-mayor.js offer). The drafted request's pair follows it,
  // then the laid-out answer's, then the live draft's thread.
  const [ask, offered] = messages.slice(-10, -8);
  assert.equal(ask.sender.id, member);
  assert.equal(offered.threadRootId, ask.id, 'the offer is under the ask, in the ask\'s thread');
  const { rows: [action] } = await pool.query(
    'SELECT * FROM bot_cards WHERE message_id = $1', [offered.id]);
  assert.deepEqual([action.kind, action.status, action.source_issue_number, action.user_id],
    ['close_request', 'open', 900001, member]);
  const why = 'You said dark mode now stays on after a refresh, so this request looks done.';
  assert.equal(action.details, why);
  assert.equal(offered.content, mayor.closeOfferText({
    name: 'Homeroom', issueNumber: 900001, title: '[Mock] Dark mode toggle resets after refresh', why }));
  assert.deepEqual(offered.metadata.homeroomBot,
    mayor.closeOfferMeta({ app: { slug: SLUG }, name: 'Homeroom', actionId: action.id, issueNumber: 900001 }));
  assert.deepEqual(offered.metadata.homeroomBot.actions.map((a) => a.label), ['Propose to close', 'Keep it open']);
  // A tap reads the request from GitHub again, which a copy cannot, and
  // says so rather than opening a vote.
  const tapped = await mayor.decideOfferTap(pool, {}, {
    user: viewer, actionId: action.id, choice: 'yes', deps: { replies: tapsNow(pool, {}, { github: { isEnabled: () => false } }) },
  });
  assert.equal(tapped.ok, true);
  // 18 Nov 2026: one card per action. The offer's card says it, in place
  // (mayor.settleOnCard), and no message under it says it again.
  const after = await whole();
  assert.equal(after.length, messages.length, 'no message under the card');
  const settled = after.find((m) => m.id === offered.id).metadata.homeroomBot.outcome;
  assert.deepEqual([settled.state, settled.text], ['failed', 'I couldn\'t propose closing it just now. Try again in a minute.']);
  // The failed tap wrote no close_issue row of its own; the two demo states'
  // rows are the only ones (#7390 added the second).
  assert.equal((await pool.query(
    'SELECT COUNT(*)::int AS n FROM issues WHERE kind = \'close_issue\' AND id NOT IN ($1, $2)',
    [demoStates.IDS.closeVote, demoStates.IDS.closeVoteNeeds])).rows[0].n, 0);

  // Second to last of the older pairs in the same chat, the bot's drafted
  // request (#4605): quoting the member's message that asked for one, with
  // the words, buttons and open action a live offer has
  // (homeroom-bot-mayor.js offer). The laid-out answer's pair follows it,
  // then the live draft's thread.
  const [fileAsk, fileOffer] = messages.slice(-8, -6);
  assert.equal(fileAsk.sender.id, member);
  assert.equal(fileOffer.threadRootId, fileAsk.id, 'the draft is under the ask, in the ask\'s thread');
  // Before the live draft's thread, the bot's laid-out answer (#6975): the
  // member's question about a weekly book club and, under it, a chat reply
  // with the same words drawn as a heading, a list and a table. Nothing is
  // recorded for it as news about a request.
  const [layoutAsk, layoutReply] = messages.slice(-6, -4);
  assert.equal(layoutAsk.sender.id, member);
  assert.equal(layoutReply.threadRootId, layoutAsk.id, 'the answer is under the question, in its thread');
  assert.equal(layoutReply.metadata.homeroomBot.kind, 'chat');
  assert.ok(layoutReply.metadata.homeroomBot.html.trim());
  assert.equal((await pool.query(
    'SELECT COUNT(*)::int AS n FROM homeroom_bot_dm_messages WHERE message_id = $1', [layoutReply.id])).rows[0].n, 0);
  // Last in the same chat (#7145), the live draft's thread: the member's ask,
  // the bot's reply, the member's second ask and the bot's reply saying the
  // change is saved on the draft. The chat's newest message is read.
  const [liveAsk, liveDone, liveAgain, liveSaved] = messages.slice(-4);
  assert.equal(liveAsk.sender.id, member);
  for (const reply of [liveDone, liveSaved]) {
    assert.equal(reply.threadRootId, liveAsk.id, 'the bot\'s replies are in the ask\'s thread');
    assert.deepEqual(reply.metadata.homeroomBot, { kind: 'chat' });
  }
  assert.equal(liveAgain.sender.id, member);
  assert.equal(liveAgain.threadRootId, liveAsk.id);
  assert.equal(chat.latestMessage.id, liveSaved.id);
  // The threads the Homeroom bot page lists for them: the first version's
  // (opened by the line that says it is being set up, holding its plan and
  // the thanks), each ask's with its reply, and the live draft's own thread.
  // Each is read, so the chat's count, the sum of its threads', is zero
  // (above).
  const platformApp = Number((await pool.query('SELECT id FROM apps WHERE slug = $1', [SLUG])).rows[0].id);
  const { rows: listedThreads } = await pool.query(
    `SELECT p.kind, p.root_message_id, p.app_id, p.last_read_message_id FROM private_threads p
      WHERE p.user_id = $1 AND p.conversation_id = $2 ORDER BY p.root_message_id`,
    [member, demoStates.IDS.botConversation]);
  assert.deepEqual(listedThreads.map((t) => [t.kind, t.root_message_id, t.app_id, t.last_read_message_id]), [
    ['first_version', plan.threadRootId, demoStates.IDS.firstVersionApp, thanks.id],
    ['idea', ask.id, null, offered.id],
    ['idea', fileAsk.id, null, fileOffer.id],
    ['idea', layoutAsk.id, null, layoutReply.id],
    ['ask', liveAsk.id, platformApp, liveSaved.id],
  ]);
  assert.equal(thanks.threadRootId, plan.threadRootId, 'the plan and the thanks are in one thread');
  const firstOpener = messages.find((m) => m.id === plan.threadRootId);
  assert.equal(firstOpener.metadata.homeroomBot.kind, 'first_version_started');
  assert.match(firstOpener.content, /I'm setting up \[shots fixture\] Book club now\./);
  const page = await require('../src/services/ai-work').privateFor(pool, { user: viewer });
  assert.equal(page.find((t) => t.rootId === plan.threadRootId).title, '[shots fixture] Book club, first version');
  const { rows: [fileAction] } = await pool.query(
    'SELECT * FROM bot_cards WHERE message_id = $1', [fileOffer.id]);
  assert.deepEqual([fileAction.kind, fileAction.status, fileAction.user_id],
    ['file_request', 'open', member]);
  assert.equal(fileAction.details, 'Show insights week by week, not only as a total.');
  assert.equal(fileOffer.content, [
    'Here is the request I\'d file on Homeroom.',
    '',
    '**Homeroom** · new request: Week by week tracking in insights',
    '',
    'Show insights week by week, not only as a total.',
    '',
    '**Where:** the insights page',
    '',
    '**Related:**',
    '- #6230 One detail column for plans and designs: build together, it is the same column',
    '',
    '**Still undecided:**',
    '- Whether a week starts on Monday or on Sunday',
    '',
    // #7136: the file the seeded draft carries.
    '**Files it carries:** demo-site.zip (4 KB). Anyone who can see the request sees their names, and its build can open them.',
    '',
    '**Done when:**',
    '- Insights show week by week, not only as a total',
    '- The same weeks are counted however the list is sorted',
  ].join('\n'));
  const { draftExtras, ...cardMeta } = fileOffer.metadata.homeroomBot;
  assert.deepEqual(cardMeta, mayor.confirmMeta('file_request', {
    app: { slug: SLUG }, name: 'Homeroom', actionId: fileAction.id, question: 'File this as a request on Homeroom?',
  }));
  // #6251: the picture the draft names is on the draft's own message.
  const { rows: draftPictures } = await pool.query(
    "SELECT filename FROM conversation_message_attachments WHERE message_id = $1 AND kind = 'image'", [fileOffer.id]);
  assert.deepEqual(draftPictures.map((r) => r.filename), ['insights.png']);
  // And on the person's own message, as the attachment offer_request names.
  const { rows: askPictures } = await pool.query(
    "SELECT filename, user_id FROM conversation_message_attachments WHERE message_id = $1 AND kind = 'image'",
    [fileAsk.id]);
  assert.deepEqual(askPictures, [{ filename: 'insights.png', user_id: member }]);
  // #7136: and the file they attached, which the draft carries as a list
  // rather than a second copy (a 20 MB zip is not stored twice).
  const { rows: askFiles } = await pool.query(
    "SELECT filename FROM conversation_message_attachments WHERE message_id = $1 AND kind <> 'image'", [fileAsk.id]);
  assert.deepEqual(askFiles.map((r) => r.filename), ['demo-site.zip']);
  assert.deepEqual(draftExtras, {
    attachmentIds: (await pool.query("SELECT id FROM conversation_message_attachments WHERE message_id = $1 AND kind = 'image'", [fileAsk.id]))
      .rows.map((r) => r.id),
    // #7136: the zip the same seeded message carries, listed by name and size.
    fileIds: (await pool.query("SELECT id FROM conversation_message_attachments WHERE message_id = $1 AND kind <> 'image'", [fileAsk.id]))
      .rows.map((r) => r.id),
    files: (await pool.query("SELECT id, filename, size_bytes FROM conversation_message_attachments WHERE message_id = $1 AND kind <> 'image'", [fileAsk.id]))
      .rows.map((r) => ({ id: r.id, name: r.filename, size: r.size_bytes })),
    related: [{ number: 6230, title: 'One detail column for plans and designs', relation: 'build_together', why: 'it is the same column' }],
    context: { saw: 'the insights page' },
    undecided: ['Whether a week starts on Monday or on Sunday'],
    doneWhen: ['Insights show week by week, not only as a total', 'The same weeks are counted however the list is sorted'],
    chatHref: '#homeroom-bot',
  });
  assert.deepEqual(fileOffer.metadata.homeroomBot.actions.map((a) => a.label), ['File it', 'Not now']);

  // A request whose change waits for approval, as the Requests board reads
  // it (routes/issues.js GET /github-issues): the change in progress on it,
  // the change that addresses it, and no session the viewer started from it.
  // To the member it reads "Waiting for approval · you", to an admin by the
  // member's name, and neither is offered Build it now.
  const request = 900017;
  const { rows: linked } = await pool.query(
    `SELECT UNNEST(cs.linked_issues) AS n, cs.id, cs.user_id, cs.status, cs.shared_at,
            cs.last_activity_at, cs.created_at, u.username
       FROM chat_sessions cs LEFT JOIN users u ON u.id = cs.user_id
      WHERE cs.app_id = (SELECT id FROM apps WHERE slug = $1) AND cs.is_headless = FALSE
        AND cardinality(cs.linked_issues) > 0 AND u.is_synthetic IS NOT TRUE
        AND cs.status IN ('active', 'promoted', 'merging')`,
    [SLUG]
  );
  const onRequest = linked.filter((row) => Number(row.n) === request);
  assert.deepEqual(onRequest.map((row) => Number(row.id)), [demoStates.IDS.awaitingProposal]);
  const { rows: startedFrom } = await pool.query(
    'SELECT 1 FROM chat_sessions WHERE created_from_issue_number = $1', [request]);
  assert.equal(startedFrom.length, 0);
  const appId = (await pool.query('SELECT id FROM apps WHERE slug = $1', [SLUG])).rows[0].id;
  for (const [viewerId, username, label] of [
    [member, 'usernode-capture', 'Waiting for approval · you'],
    [ids['usernode-capture-admin'], 'usernode-capture-admin', 'Waiting for approval · usernode-capture'],
  ]) {
    const issue = {
      number: request, title: '[Mock] Issue with an open proposal against it', body: '', htmlUrl: '',
      bounty_count: 0, my_bounty: false, created_by_username: 'staging-tester', headless: null, bot: null,
      in_progress: composeInProgress(onRequest, [], viewerId),
      myPrSessionId: null,
      addressed_by: (await resolveIssueProposalRefs(pool, appId, [request], viewerId)).get(request) || null,
      chatCount: 0, lastMessageAt: null, title_fallback: false, priority: null, assignee: null, category: null,
    };
    const AppView = loadAppView({ id: viewerId, username });
    assert.equal(issue.addressed_by.state, 'review');
    assert.equal(AppView._inProgressChipSpec(issue).label, label);
    assert.equal(AppView._issueAwaitingApproval(issue), true);
    assert.equal(AppView._issuePrimaryActionSpec(issue), null, 'no Build it now');
  }

  // Standings rows that open onto recorded activities, read through the
  // Leaderboard's own routes: the season's board names three players by a
  // handle, and the drill-down the pane asks for with that handle lists
  // their two activities each, with when each happened. Players the state
  // does not name keep no handle.
  const origin = await serveStandings(t, pool, copies);
  const board = await (await fetch(`${origin}/api/v4/leaderboard`)).json();
  assert.equal(board.data.event.id, 900501);
  const named = board.data.leaderboard.filter((row) => row.discord);
  assert.deepEqual(named.map((row) => row.display_name).sort(),
    ['shots_fixture_ada', 'shots_fixture_bo', 'shots_fixture_cy']);
  assert.ok(board.data.leaderboard.some((row) => !row.discord && row.display_name), 'participant 3 is left alone');
  // #5807: a player the state gave no handle still carries a row_ref, and
  // the drill-down the pane asks for with it opens (nothing recorded for
  // them, so the list is empty — not the "No identifier" line).
  for (const row of board.data.leaderboard.filter((r) => !r.discord)) {
    assert.match(row.row_ref, /^[A-Za-z0-9_-]{22}$/, row.display_name);
    const drill = await (await fetch(`${origin}/api/v4/leaderboard/user-activities?season_event_id=900501`
      + `&participant_ref=${encodeURIComponent(row.row_ref)}`)).json();
    assert.equal(drill.success, true, row.display_name);
    assert.deepEqual(drill.data, []);
  }
  for (const row of named) {
    const drill = await (await fetch(`${origin}/api/v4/leaderboard/user-activities?season_event_id=900501`
      + `&participant_identifier=${encodeURIComponent(row.bech32m || row.discord)}`)).json();
    assert.equal(drill.success, true, row.discord);
    assert.equal(drill.data.length, 2, row.discord);
    assert.deepEqual(drill.data.map((a) => a.activity_type).sort(), ['bug', 'onchain']);
    for (const activity of drill.data) {
      assert.match(activity.description, /^\[shots fixture\] /);
      assert.ok(Date.parse(activity.activity_at) < Date.now(), 'it says when it happened');
    }
  }

  // The graded fixture row (#3200): ada's "Reported a reproducible bug."
  // carries the grader's reason in the drill-down's own response, so the
  // activity row can show why it earned its points. Her other row and the
  // other players' rows stay ungraded.
  const ada = named.find((row) => row.display_name === 'shots_fixture_ada');
  const adaDrill = await (await fetch(`${origin}/api/v4/leaderboard/user-activities?season_event_id=900501`
    + `&participant_identifier=${encodeURIComponent(ada.bech32m || ada.discord)}`)).json();
  const adaBug = adaDrill.data.find((a) => a.activity_type === 'bug');
  assert.equal(adaBug.metadata.grade.reason,
    'Says what broke, where, and what was expected. Easy to act on.');
  assert.equal(adaDrill.data.find((a) => a.activity_type === 'onchain').metadata.grade, undefined,
    'her ungraded row carries no grade');
  for (const row of named.filter((r) => r !== ada)) {
    const drill = await (await fetch(`${origin}/api/v4/leaderboard/user-activities?season_event_id=900501`
      + `&participant_identifier=${encodeURIComponent(row.bech32m || row.discord)}`)).json();
    assert.ok(drill.data.every((a) => !(a.metadata || {}).grade), row.display_name);
  }
  // A second install re-writes the same grade onto the same row: nothing
  // new appears, and the row count stays at two per player.
  const again = await demoStates.installDemoStates({ base: base.input, head: head.input },
    ['shots-demo-standings-graded-v1']);
  assert.deepEqual(again.skipped, []);
  assert.deepEqual(again.installed.map((s) => s.id), ['shots-demo-standings-graded-v1']);
  const { rows: [activities] } = await base.pool.query(
    `SELECT COUNT(*)::int AS n, COUNT(DISTINCT user_id)::int AS players FROM user_activities
      WHERE metadata->>'fixture' = $1 AND challenge_id = ANY($2::bigint[])`,
    ['shots-demo', [900505, 900506]]);
  assert.deepEqual(activities, { n: 6, players: 3 });
  const { rows: [graded] } = await base.pool.query(
    `SELECT COUNT(*)::int AS n FROM user_activities
      WHERE metadata->>'fixture' = $1 AND metadata ? 'grade'`, ['shots-demo']);
  assert.equal(graded.n, 1, 'exactly one graded fixture row, still');

  // A change the member voted on that went live, and its row, read through
  // the bell's own reader (#4787). #5487: the bell no longer lists a
  // went-live row about a merged change (MERGED_HIDDEN_KINDS), so listForUser
  // returns none of them and the count does not include it; the row itself
  // is stored all the same (the raw bellRows above) and the exact lookup
  // still resolves it, live rather than going live.
  const bell = await notificationsSvc.listForUser(pool, member);
  const votedLive = bell.filter((row) => row.kind === 'voted_change_merged');
  assert.equal(votedLive.length, 0, 'the went-live news about a merged change is off the list');
  assert.equal(await notificationsSvc.countUnread(pool, member), 0);
  const stored = await notificationsSvc.getForUser(pool, member, (await pool.query(
    `SELECT id FROM notifications WHERE user_id = $1 AND kind = 'voted_change_merged' AND session_id = $2`,
    [member, demoStates.IDS.votedLiveProposal])).rows[0].id);
  assert.equal(Number(stored.session_id), demoStates.IDS.votedLiveProposal);
  assert.equal(stored.session_status, 'merged', 'live, not going live');
  assert.equal(stored.pr_title, '[shots fixture] Bigger buttons on the request list');
  assert.equal(stored.app_slug, SLUG);
  assert.equal(stored.read_at, null);
  // Homeroom bot's three rings, through the same reader: in the member's
  // chat with the bot, so the bell lists them, newest first, worded from
  // their detail as the push and the bell word it (16 Oct 2026).
  const notifyCopy = require('../src/services/homeroom-bot-notify-copy');
  const rings = bell.filter((row) => row.kind === 'build_needs_you');
  assert.equal(rings.length, 3);
  assert.ok(rings.every((row) => Number(row.conversation_id) === demoStates.IDS.botConversation && row.read_at));
  const said = rings.map((row) => notifyCopy.parseBotDetail(row.detail));
  assert.deepEqual(said.map((d) => [d.moment, d.said, d.issueNumber]), [
    ['needs_you', 'question', demoStates.IDS.botRingRequests[0]],
    ['needs_you', 'decide', demoStates.IDS.botRingRequests[1]],
    ['needs_you', 'blocked', demoStates.IDS.botRingRequests[2]],
  ]);
  assert.deepEqual(said.map((d) => d.requestTitle), ['[shots fixture] A weekly dinner rota', '', '[shots fixture] Add a search box'],
    'the middle one\'s title was never kept');
  const { rows: [votedOn] } = await pool.query(
    `SELECT pv.vote, cs.user_id, cs.status FROM pr_votes pv JOIN chat_sessions cs ON cs.id = pv.session_id
      WHERE pv.session_id = $1 AND pv.user_id = $2`, [demoStates.IDS.votedLiveProposal, member]);
  assert.deepEqual([votedOn.vote, votedOn.user_id, votedOn.status], ['yes', ids['usernode-capture-admin'], 'merged']);

  // A change Homeroom bot built from the member's request, up for a vote:
  // the bot's account made it, from the request it links, and the shared
  // fragment the Workshop's payloads carry (requested_by_me) reads it as
  // the member's and nobody else's, so it is their Your work, by the bot.
  const { rows: [botBuilt] } = await pool.query(
    `SELECT cs.status, cs.check_state, cs.linked_issues, u.username, u.is_synthetic,
            ${botRequestedBySql('cs', '$2')} AS mine, ${botRequestedBySql('cs', '$3')} AS admins
       FROM chat_sessions cs JOIN users u ON u.id = cs.user_id WHERE cs.id = $1`,
    [demoStates.IDS.botBuiltProposal, member, ids['usernode-capture-admin']]);
  assert.deepEqual(botBuilt, {
    status: 'promoted', check_state: 'pending', linked_issues: [demoStates.IDS.botBuiltRequest],
    username: 'homeroom_bot', is_synthetic: true, mine: true, admins: false,
  });
  const memberView = loadAppView({ id: member, username: 'usernode-capture' });
  assert.equal(memberView._botBuilt(botBuilt), true);

  // A change of the member's whose checks are part-way through, read the
  // way the Testing card and the Workshop row's Checks chip read it: the
  // slower half is the declared checks', three quarters done (#4727).
  const { rows: [partWay] } = await pool.query(
    `SELECT id, status, user_id, staging_url, check_state, check_phase, checks_progress
       FROM chat_sessions WHERE id = $1`, [demoStates.IDS.checksProposal]);
  assert.deepEqual([partWay.status, partWay.user_id, partWay.check_state, partWay.check_phase],
    ['promoted', member, 'pending', 'testing']);
  const testingCard = JSON.parse(JSON.stringify(memberView._changeTestingView(partWay)));
  assert.deepEqual(testingCard.segments.map((s) => [s.pct, s.state]), [[100, 'done'], [74, 'moving']]);
  assert.match(testingCard.note[0], /three quarters done/);
  const chip = JSON.parse(JSON.stringify(memberView._checksChipProgress(
    memberView._checksProgressView(partWay), true, partWay.checks_progress)));
  assert.deepEqual(chip, { done: 620, total: 840, pct: 74, text: '620 of 840 checks done' });
  assert.equal(partWay.checks_progress.unit.done, true, 'the unit suite finished');

  // Homeroom bot's tab, read through its own reader (ai-work.js workFor),
  // as the member: under Waiting & in progress, their request whose build
  // waits its turn, their request nobody picked up (which the tab folds
  // under Not moving), and their change on a project of somebody else's
  // whose one vote is in while its checks still run (18 Nov 2026).
  const tab = await require('../src/services/ai-work').workFor(pool, {
    user: { id: member, username: 'usernode-capture' }, showSelfHosted: true,
  });
  const queuedRow = tab.waiting.find((row) => row.app?.slug === SLUG && row.number === demoStates.IDS.queuedRequest);
  assert.ok(queuedRow, 'the request waiting its turn is listed under Waiting');
  assert.equal(queuedRow.title, '[shots fixture] Show who is online on the members page');
  assert.deepEqual([queuedRow.work.stage, queuedRow.work.line?.code], ['building', 'queued']);
  const stillRow = tab.waiting.find((row) => row.app?.slug === SLUG && row.number === 900013);
  assert.ok(stillRow, 'the request nobody picked up is listed under Waiting');
  assert.deepEqual([stillRow.work.stage, stillRow.work.line?.code], ['reading', 'waiting'], 'the rows Not moving folds');
  assert.equal(stillRow.href, `#app/${SLUG}/dev/issues/900013`);
  const approvedRow = tab.waiting.find((row) => row.app?.slug === 'shots-demo-choir');
  assert.ok(approvedRow, 'the approved change is listed under Waiting');
  assert.deepEqual([approvedRow.kind, approvedRow.work.stage, approvedRow.work.line?.code],
    ['change', 'checking', 'approved_checking']);
  const { rows: [choir] } = await pool.query(
    `SELECT a.created_by, a.approvals_required, cs.user_id, cs.check_state,
            (SELECT COUNT(*)::int FROM pr_votes pv WHERE pv.session_id = cs.id AND ${currentVotePredicateSql('pv', 'cs')}) AS counted
       FROM apps a JOIN chat_sessions cs ON cs.app_id = a.id WHERE cs.id = $1`, [demoStates.IDS.approvedProposal]);
  assert.deepEqual([Number(choir.created_by), choir.approvals_required, Number(choir.user_id), choir.check_state, choir.counted],
    [ids['staging-demo-general-lin'], 1, member, 'pending', 1]);

  // The full admin's weekly allowance nearly spent: under 15% left, so the
  // credits pill is red, whichever credit policy the copy runs; the
  // member's is untouched.
  const fullAdmin = ids['usernode-shots-full-admin'];
  const policy = process.env.IDENTITY_CREDIT_POLICY;
  try {
    for (const each of [undefined, 'tiered']) {
      if (each) process.env.IDENTITY_CREDIT_POLICY = each;
      else delete process.env.IDENTITY_CREDIT_POLICY;
      const budget = await limits.getBudgetSnapshot(pool, fullAdmin);
      assert.deepEqual([budget.limitCents, budget.spentCents, budget.remainingCents, budget.capWindow],
        [5000, 4600, 400, 'weekly'], each || 'legacy');
      assert.ok(budget.remainingCents / budget.limitCents < 0.15, 'red');
    }
  } finally {
    if (policy === undefined) delete process.env.IDENTITY_CREDIT_POLICY;
    else process.env.IDENTITY_CREDIT_POLICY = policy;
  }
  assert.equal((await limits.getBudgetSnapshot(pool, member)).spentCents, 0, 'the member\'s allowance is untouched');

  // 18 Nov 2026 (#6822): the work-status family, read through the platform's
  // own code. A change the member owes a vote on while Homeroom bot updates
  // it: the turn marker makes updateComingSql read 'running', so Needs you's
  // VOTE_OPEN_SQL leaves it out, and the derived row says it is being
  // updated. An approved change catching up with main reads as syncing. And
  // the one whose update landed is open for votes again, so it is Needs
  // you's Vote.
  const progress = require('../src/services/homeroom-bot-progress');
  const workState = require('../src/services/work-state');
  const voteReady = require('../src/services/vote-ready');
  const factsOf = async (id) => (await pool.query(
    `SELECT cs.status, cs.check_state, cs.check_phase, cs.integration_merges_clean,
            cs.integration_block_reasons, ${progress.updateComingSql('cs')} AS update_coming
       FROM chat_sessions cs WHERE cs.id = $1`, [id])).rows[0];
  const updating = await factsOf(demoStates.IDS.updateRunningProposal);
  assert.equal(updating.update_coming, 'running', 'a turn is in flight on it');
  assert.equal(voteReady.syncStand(updating), null);
  const syncing = await factsOf(demoStates.IDS.approvedSyncingProposal);
  assert.equal(syncing.update_coming, null);
  assert.equal(voteReady.syncStand(syncing), 'syncing', 'its yes is in and it catches up with main');
  assert.equal(voteReady.syncStand(await factsOf(demoStates.IDS.voteAfterUpdateProposal)), null);
  await workState.refresh(pool, [
    { sessionId: demoStates.IDS.updateRunningProposal }, { sessionId: demoStates.IDS.approvedSyncingProposal },
    { sessionId: demoStates.IDS.voteAfterUpdateProposal },
  ]);
  const stateOf = async (id) => {
    const row = (await pool.query(
      `SELECT stage, line, vote_open FROM work_states WHERE item_kind = 'change' AND item_ref = $1`, [id])).rows[0];
    return [row.stage, row.line ? row.line.code || null : null, row.vote_open];
  };
  assert.deepEqual(await stateOf(demoStates.IDS.updateRunningProposal), ['building', 'revising', false],
    'the bot\'s tab says Updating, and no vote is asked for while it runs');
  assert.deepEqual(await stateOf(demoStates.IDS.approvedSyncingProposal), ['checking', 'syncing', false]);
  assert.deepEqual(await stateOf(demoStates.IDS.voteAfterUpdateProposal), ['up_for_vote', null, true],
    'its update landed: the vote is open again');

  // 22 Nov 2026 (#6989): a request with an open vote to close it, on the
  // staging mock request the close offer also names. lin proposed it and
  // voted yes, ada voted no, and the member has not voted, so the page shows
  // a tally and still owes them a vote. The table's trigger joined the
  // request's thread, and the two system lines are the create route's own.
  const { rows: [closeVote] } = await pool.query(
    `SELECT i.kind, i.status, i.payload, i.created_by, i.thread_id,
            i.thread_id = (SELECT t.id FROM threads t WHERE t.app_id = i.app_id AND t.number = $3) AS on_request,
            (SELECT COUNT(*)::int FROM issue_votes v WHERE v.issue_id = i.id AND v.vote = 'up') AS yes,
            (SELECT COUNT(*)::int FROM issue_votes v WHERE v.issue_id = i.id AND v.vote = 'down') AS no,
            (SELECT COUNT(*)::int FROM issue_votes v WHERE v.issue_id = i.id AND v.user_id = $2) AS mine
       FROM issues i WHERE i.id = $1`,
    [demoStates.IDS.closeVote, member, 900001]
  );
  assert.deepEqual([closeVote.kind, closeVote.status, closeVote.payload, Number(closeVote.created_by)],
    ['close_issue', 'open', {
      issueNumber: 900001,
      issueTitle: '[Mock] Dark mode toggle resets after refresh',
      reason: 'Dark mode stays on after a refresh now, so this looks done.',
    }, ids['staging-demo-general-lin']]);
  assert.ok(closeVote.thread_id, 'the trigger joined the request\'s thread');
  assert.equal(closeVote.on_request, true);
  assert.deepEqual([closeVote.yes, closeVote.no, closeVote.mine], [1, 1, 0]);
  const { rows: closeLines } = await pool.query(
    `SELECT thread_type, thread_ref, msg_type, content FROM chat_messages
      WHERE (thread_type = 'governance' AND thread_ref = $1)
         OR (thread_type = 'issue' AND thread_ref = $2 AND content LIKE 'staging-demo-general-lin proposed closing issue%')
      ORDER BY thread_type`,
    [demoStates.IDS.closeVote, 900001]
  );
  assert.deepEqual(closeLines.map((row) => [row.thread_type, Number(row.thread_ref), row.msg_type]), [
    ['governance', demoStates.IDS.closeVote, 'system'],
    ['issue', 900001, 'system'],
  ]);
  assert.ok(closeLines.every((row) => row.content
    === 'staging-demo-general-lin proposed closing issue #900001: "[Mock] Dark mode toggle resets after refresh"'));

  // 2 Dec 2026 (#7390): a second open vote to close a request, on a mock
  // request no change closes, so Needs you lists it as its own decision
  // instead of folding it into the change that closes 900001-900010.
  const { rows: [closeNeeds] } = await pool.query(
    `SELECT i.kind, i.status, i.payload, i.created_by, i.thread_id,
            i.thread_id = (SELECT t.id FROM threads t WHERE t.app_id = i.app_id AND t.number = $3) AS on_request,
            (SELECT COUNT(*)::int FROM issue_votes v WHERE v.issue_id = i.id AND v.vote = 'up') AS yes,
            (SELECT COUNT(*)::int FROM issue_votes v WHERE v.issue_id = i.id AND v.vote = 'down') AS no,
            (SELECT COUNT(*)::int FROM issue_votes v WHERE v.issue_id = i.id AND v.user_id = $2) AS mine
       FROM issues i WHERE i.id = $1`,
    [demoStates.IDS.closeVoteNeeds, member, 9006503]
  );
  assert.deepEqual([closeNeeds.kind, closeNeeds.status, closeNeeds.payload, Number(closeNeeds.created_by)],
    ['close_issue', 'open', {
      issueNumber: 9006503,
      issueTitle: '[Mock] Dark mode toggle forgets its setting after refresh',
      reason: 'Dark mode stays on after a refresh now, so this looks done.',
    }, ids['staging-demo-general-lin']]);
  assert.ok(closeNeeds.thread_id, 'the trigger joined the request\'s thread');
  assert.equal(closeNeeds.on_request, true);
  assert.deepEqual([closeNeeds.yes, closeNeeds.no, closeNeeds.mine], [1, 1, 0]);
  const { rows: closeNeedsLines } = await pool.query(
    `SELECT thread_type, thread_ref, msg_type, content FROM chat_messages
      WHERE (thread_type = 'governance' AND thread_ref = $1)
         OR (thread_type = 'issue' AND thread_ref = $2
             AND content LIKE 'staging-demo-general-lin proposed closing issue%')
      ORDER BY thread_type`,
    [demoStates.IDS.closeVoteNeeds, 9006503]
  );
  assert.deepEqual(closeNeedsLines.map((row) => [row.thread_type, Number(row.thread_ref), row.msg_type]), [
    ['governance', demoStates.IDS.closeVoteNeeds, 'system'],
    ['issue', 9006503, 'system'],
  ]);
  assert.ok(closeNeedsLines.every((row) => row.content
    === 'staging-demo-general-lin proposed closing issue #9006503: '
      + '"[Mock] Dark mode toggle forgets its setting after refresh"'));
  // Through the member's Needs you feed: this close vote is a governance row
  // of its own. Write the staging seed's change that also closes
  // 900001-900010 (src/db/migrate.js, seedStagingChangeAlsoCloses), as a real
  // copy holds it: Needs you folds the first close vote into its ballot, while
  // this one stays a row of its own.
  await pool.query(
    `INSERT INTO chat_sessions
       (app_id, user_id, branch_name, pr_title, pr_number, status, linked_issues,
        shared_at, approval_epoch, created_at)
     SELECT a.id, u.id, 'staging-fixture/change-also-closes',
            '[staging fixture] Ten small fixes for the request pages', 96231, 'promoted',
            ARRAY[900001, 900002, 900003, 900004, 900005, 900006, 900007, 900008, 900009, 900010],
            NOW(), 1, NOW() - INTERVAL '5 minutes'
       FROM apps a, users u
      WHERE a.slug = $1 AND u.username = 'usernode-capture'`,
    [SLUG]
  );
  const needs = await needsFeedFor(pool, { user: { id: member } });
  const closeNeedsRow = needs.find((item) => item.kind === 'governance' && item.id === demoStates.IDS.closeVoteNeeds);
  assert.ok(closeNeedsRow, 'the member\'s Needs you lists the close vote');
  assert.deepEqual(closeNeedsRow.decision, {
    kind: 'close_issue', issueNumber: 9006503,
    issueTitle: '[Mock] Dark mode toggle forgets its setting after refresh',
    reason: 'Dark mode stays on after a refresh now, so this looks done.',
  });
  assert.ok(!needs.some((item) => item.kind === 'governance' && item.id === demoStates.IDS.closeVote),
    'the close vote a change also closes is folded into its ballot');

  // 2 Dec 2026 (#7380): a request Homeroom bot filed and handed back to a
  // person to decide, on a project of somebody else's the member is in. Its
  // author is the bot (so the list names it), its look found a person's
  // decision owed, and its note is the last word in its discussion.
  assert.ok(result.installed.some((state) => state.id === 'shots-demo-member-bot-request-waiting-v1'));
  const { rows: [botWaiting] } = await pool.query(
    `SELECT r.created_by, u.username, u.is_synthetic, r.author_login, a.name AS app_name
       FROM requests r JOIN users u ON u.id = r.created_by JOIN apps a ON a.id = r.app_id
      WHERE r.app_id = $1 AND r.number = $2`,
    [demoStates.IDS.botWaitingApp, demoStates.IDS.botWaitingRequest]
  );
  assert.deepEqual([botWaiting.username, botWaiting.is_synthetic, botWaiting.author_login, botWaiting.app_name],
    ['homeroom_bot', true, 'homeroom_bot', '[shots fixture] Reading circle']);
  const { rows: [look] } = await pool.query(
    `SELECT mode, verdict, determined FROM homeroom_bot_runs
      WHERE app_id = $1 AND issue_number = $2 ORDER BY id DESC LIMIT 1`,
    [demoStates.IDS.botWaitingApp, demoStates.IDS.botWaitingRequest]
  );
  assert.deepEqual([look.mode, look.verdict, look.determined], ['live', 'person', true]);
  const { rows: [noteRow] } = await pool.query(
    `SELECT p.kind, m.user_id, m.thread_type, m.thread_ref, m.content,
            (SELECT COUNT(*)::int FROM chat_messages later
              WHERE later.app_id = m.app_id AND later.thread_type = 'issue' AND later.thread_ref = m.thread_ref
                AND later.id > m.id) AS later
       FROM homeroom_bot_posts p JOIN chat_messages m ON m.id = p.thread_message_id
      WHERE p.app_id = $1 AND p.issue_number = $2 ORDER BY p.id DESC LIMIT 1`,
    [demoStates.IDS.botWaitingApp, demoStates.IDS.botWaitingRequest]
  );
  assert.deepEqual([noteRow.kind, Number(noteRow.user_id), noteRow.thread_type, Number(noteRow.thread_ref),
    noteRow.later], ['person', Number(botWaiting.created_by), 'issue', demoStates.IDS.botWaitingRequest, 0]);
  assert.match(noteRow.content, /A person needs to decide this one/);
  await workState.ensure(pool, [{ appId: demoStates.IDS.botWaitingApp, issueNumber: demoStates.IDS.botWaitingRequest }]);
  const waiting = (await workState.forRequests(pool, demoStates.IDS.botWaitingApp,
    [demoStates.IDS.botWaitingRequest])).get(Number(demoStates.IDS.botWaitingRequest));
  assert.deepEqual([waiting.stage, waiting.why], ['waiting_for_you', 'decide'],
    'its look handed it back to a person to decide');
});

// 2 Dec 2026 (#7390): the second close vote is its own row on Needs you, so
// a second install must not write a second one.
test('the Needs you close vote installs twice without a second row', { timeout: 180000 }, async (t) => {
  const copies = await pairOfCopies(t);
  if (!copies) return;
  const { base, head } = copies;
  const id = 'shots-demo-member-close-vote-needs-v1';
  const first = await demoStates.installDemoStates({ base: base.input, head: head.input }, [id]);
  assert.deepEqual(first.skipped, []);
  assert.deepEqual(first.installed.map((state) => state.id), [id]);
  for (const side of [base, head]) {
    assert.ok(!(await demoStates.inspectDemoStates(side.input)).includes(id), `${side.name} holds it already`);
  }
  const again = await demoStates.installDemoStates({ base: base.input, head: head.input }, [id]);
  assert.ok(!again.installed.some((state) => state.id === id), 'a second install adds nothing');
  const platformApp = Number((await base.pool.query('SELECT id FROM apps WHERE slug = $1', [SLUG])).rows[0].id);
  for (const side of [base, head]) {
    const { rows: [held] } = await side.pool.query(
      `SELECT (SELECT COUNT(*)::int FROM issues
                WHERE app_id = $1 AND kind = 'close_issue' AND status = 'open'
                  AND (payload->>'issueNumber')::int = 9006503) AS open_close,
              (SELECT COUNT(*)::int FROM issue_votes WHERE issue_id = $2) AS votes`,
      [platformApp, demoStates.IDS.closeVoteNeeds]
    );
    assert.deepEqual([held.open_close, held.votes], [1, 2], side.name);
  }
});

// 18 Nov 2026 (#6822): a declared change about a screen both copies already
// have, which no ready-made state holds, is recorded as no visible change
// (so the card says "Can't be shown on a copy", with the reason) and told
// to the platform once, not once per round. The shots machine is the
// platform's (stubbed here, as tests/shots-state.test.js stubs it), so what
// is read is the declaration it is handed and the report that is filed.
test('an existing-screen claim no copy can show is recorded as no visible change, and Homeroom is told once', { timeout: 180000 }, async (t) => {
  const copies = await pairOfCopies(t);
  if (!copies) return;
  const pool = copies.base.pool;
  const homeroomBot = require('../src/services/homeroom-bot');
  const shotsState = require('../src/services/shots-state');
  const shotsView = require('../src/services/shots-view');
  const github = require('../src/services/github');
  const appended = [];
  shotsState._setWorkflowForTests({ shotsDeclared: async (d) => { appended.push(d); return null; } });
  const filed = [];
  const originalIssue = github.createIssue;
  github.createIssue = async (owner, repo, issue) => {
    filed.push({ owner, repo, ...issue });
    return { number: 9000 + filed.length, html_url: null };
  };
  t.after(() => {
    shotsState._setWorkflowForTests(null);
    github.createIssue = originalIssue;
  });
  const bot = (await pool.query(`INSERT INTO users (username, password, is_synthetic, display_name)
       VALUES ('homeroom_bot', 'x', TRUE, 'Homeroom bot') RETURNING id`)).rows[0];
  const installed = await demoStates.installDemoStates({ base: copies.base.input, head: copies.head.input },
    ['shots-demo-member-vote-update-running-v1']);
  assert.deepEqual(installed.skipped, []);
  assert.equal(installed.installed.length, 1);
  // The change is one to Homeroom itself: only its own copies get demo states.
  const app = { id: demoStates.IDS.workStatusApp, slug: homeroomBot.PLATFORM_SELF_APP_SLUG };
  const session = { id: demoStates.IDS.updateRunningProposal };
  const head = 'a'.repeat(40);
  const reason = 'A staged copy has no change with an update running on it, and no state holds one';
  const config = { platformRepoUrl: 'https://github.com/Usernode-Labs/social-vibecoding' };
  await homeroomBot.recordUnstageable(pool, config, { app, bot, session, head, reason });

  assert.equal(appended.length, 1, 'the declaration reaches the shots machine');
  assert.equal(appended[0].sessionId, session.id);
  assert.equal(appended[0].head, head);
  assert.deepEqual(appended[0].intent, {
    version: 1, impact: 'none', rationale: `${shotsView.UNSTAGEABLE_PREFIX} ${reason}`, stories: [],
  });
  // A stored declaration like it reads as \`unstageable\` in the view the
  // card draws from, with the reason; an ordinary no-visible-change does not.
  const shown = shotsView.fromSnapshot({
    shots_state: 'not_required',
    shots_detail: { impact: 'none', required: false, rationale: `${shotsView.UNSTAGEABLE_PREFIX} ${reason}` },
  }, head);
  assert.deepEqual(shown.unstageable, { reason });
  assert.equal(shotsView.fromSnapshot({
    shots_state: 'not_required', shots_detail: { impact: 'none', required: false, rationale: 'Nothing visible.' },
  }, head).unstageable, undefined);
  assert.equal(filed.length, 1, 'one report names the state the copies lack');
  assert.match(filed[0].title, /Before & after shots: no demo state for/);
  assert.match(filed[0].body, new RegExp(reason));

  // The same missing state again: nothing new is filed.
  await homeroomBot.recordUnstageable(pool, config, { app, bot, session, head, reason });
  assert.equal(filed.length, 1);
  // And nothing when the platform repository is not configured: the
  // rationale is still recorded.
  await homeroomBot.recordUnstageable(pool, { ...config, platformRepoUrl: null },
    { app, bot, session, head, reason: 'A change whose update failed' });
  assert.equal(filed.length, 1, 'no signal without a board to file it on');
  assert.equal(appended.length, 3);
  assert.equal(appended[2].intent.rationale,
    `${shotsView.UNSTAGEABLE_PREFIX} A change whose update failed`);
  // Another app's change: Homeroom's demo states are never on its copies, so
  // nothing is filed on Homeroom's board. The reason is still recorded on
  // the change.
  await homeroomBot.recordUnstageable(pool, config,
    { app: { id: demoStates.IDS.workStatusApp, slug: 'shots-demo-vote-updates' }, bot, session, head,
      reason: 'A ledger of that app with pending and approved expenses' });
  assert.equal(filed.length, 1, 'no report on Homeroom\'s board for another app\'s change');
  assert.equal(appended.length, 4);
  assert.equal(appended[3].intent.rationale,
    `${shotsView.UNSTAGEABLE_PREFIX} A ledger of that app with pending and approved expenses`);
});

// A real copy's staging seeds open the member's chat with Homeroom bot at
// boot (src/db/migrate.js seedStagingMainChatLastVisit and the private
// thread seeds), with an id of the sequence's, before any demo state is
// written. Until 18 Nov 2026 every chat state asked for no chat at all, so
// a real copy got none of them: the first version's Building it, the close
// offer, the drafted request and the bot's rings were never on the copies.
test('the chat states go into the chat a copy\'s staging seeds already opened', { timeout: 180000 }, async (t) => {
  const copies = await pairOfCopies(t);
  if (!copies) return;
  const { base, head } = copies;
  for (const { pool } of [base, head]) {
    await pool.query(
      `INSERT INTO users (username, password, is_synthetic, display_name)
       VALUES ('homeroom_bot', 'staging-demo-not-a-login', TRUE, 'Homeroom bot')`);
    const { rows: people } = await pool.query(
      `SELECT id, username FROM users WHERE username IN ('usernode-capture', 'homeroom_bot')`);
    const member = people.find((row) => row.username === 'usernode-capture').id;
    const bot = people.find((row) => row.username === 'homeroom_bot').id;
    const { rows: [chat] } = await pool.query(
      `INSERT INTO conversations (kind, created_by) VALUES ('direct', $1) RETURNING id`, [member]);
    await pool.query(
      `INSERT INTO conversation_direct_pairs (conversation_id, user_low_id, user_high_id)
       VALUES ($1, LEAST($2::int, $3::int), GREATEST($2::int, $3::int))`, [chat.id, member, bot]);
    await pool.query(
      `INSERT INTO conversation_members (conversation_id, user_id, role, status)
       VALUES ($1, $2, 'member', 'member'), ($1, $3, 'member', 'member')`, [chat.id, member, bot]);
    await pool.query(
      `INSERT INTO conversation_messages (conversation_id, sender_id, content, idempotency_key, created_at)
       VALUES ($1, $2, 'Staging demo: anything else?', 'staging-demo-main-chat-caught-up', NOW() - INTERVAL '2 days')`,
      [chat.id, bot]);
  }
  const chatStates = ['shots-demo-member-first-version-thanks-v1', 'shots-demo-member-bot-close-offer-v1',
    'shots-demo-member-bot-file-offer-v1', 'shots-demo-member-bot-laid-out-reply-v1', 'shots-demo-member-bot-rings-v1'];
  for (const side of [base, head]) {
    const ready = await demoStates.inspectDemoStates(side.input);
    for (const id of chatStates) assert.ok(ready.includes(id), `${id} is ready beside the seeds' chat`);
  }
  const result = await demoStates.installDemoStates({ base: base.input, head: head.input }, chatStates);
  assert.deepEqual(result.skipped, []);
  assert.deepEqual(result.installed.map((state) => state.id), chatStates);
  const pool = base.pool;
  const { rows: [seeded] } = await pool.query(
    `SELECT p.conversation_id FROM conversation_direct_pairs p
       JOIN users m ON m.username = 'usernode-capture' JOIN users b ON b.username = 'homeroom_bot'
      WHERE p.user_low_id = LEAST(m.id, b.id) AND p.user_high_id = GREATEST(m.id, b.id)`);
  const chatId = Number(seeded.conversation_id);
  assert.notEqual(chatId, demoStates.IDS.botConversation, 'the seeds\' own chat');
  assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM conversations WHERE id = $1',
    [demoStates.IDS.botConversation])).rows[0].n, 0, 'no second chat with the bot');
  const { rows: threads } = await pool.query(
    'SELECT kind, conversation_id, root_message_id FROM private_threads ORDER BY root_message_id');
  assert.deepEqual(threads.map((row) => [row.kind, Number(row.conversation_id)]),
    [['first_version', chatId], ['idea', chatId], ['idea', chatId], ['idea', chatId]]);
  // The laid-out answer (#6975) is a chat reply, under its ask, with the
  // words laid out beside them, and no record of news about a request.
  const { rows: [layoutAsk] } = await pool.query(
    "SELECT id FROM conversation_messages WHERE idempotency_key = 'shots-fixture-hrbot-layout-ask'");
  const { rows: [layoutReply] } = await pool.query(
    `SELECT id, thread_root_id, metadata FROM conversation_messages
      WHERE idempotency_key = 'shots-fixture-hrbot-layout-reply'`);
  assert.equal(layoutReply.metadata.homeroomBot.kind, 'chat');
  assert.match(layoutReply.metadata.homeroomBot.html, /<h3>.*<\/h3>[\s\S]*<ul>[\s\S]*<table>/);
  assert.equal(Number(layoutReply.thread_root_id), Number(layoutAsk.id));
  assert.equal((await pool.query(
    'SELECT COUNT(*)::int AS n FROM homeroom_bot_dm_messages WHERE message_id = $1', [layoutReply.id])).rows[0].n, 0,
  'a plain chat answer records no news about a request');
  // Where the brief sends the agent is that thread, in that chat.
  assert.equal(result.installed[0].shows[0].path, `/#homeroom-bot/thread/${Number(threads[0].root_message_id)}`);
  const { rows: rings } = await pool.query(
    `SELECT conversation_id FROM notifications WHERE kind = 'build_needs_you'`);
  assert.equal(rings.length, 3);
  assert.ok(rings.every((row) => Number(row.conversation_id) === chatId), 'the rings open the same chat');
  // The seeds' own line is left as it was.
  assert.equal((await pool.query(
    `SELECT COUNT(*)::int AS n FROM conversation_messages WHERE idempotency_key = 'staging-demo-main-chat-caught-up'`))
    .rows[0].n, 1);
});

// Every row a table holds, keyed by its primary key (the whole row where it
// has none), as row_to_json writes it.
async function tableRows(pool, table) {
  const { rows: key } = await pool.query(
    `SELECT a.attname FROM pg_index i
       JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
      WHERE i.indrelid = $1::regclass AND i.indisprimary
      ORDER BY array_position(i.indkey, a.attnum)`, [table]);
  const { rows } = await pool.query(`SELECT row_to_json(t) AS row FROM ${table} t`);
  return new Map(rows.map(({ row }) => [
    JSON.stringify(key.length ? key.map(({ attname }) => row[attname]) : row), row]));
}

test('both copies hold the same demo-state rows, every time in them from the pair\'s one moment', { timeout: 180000 }, async (t) => {
  const copies = await pairOfCopies(t);
  if (!copies) return;
  const { base, head } = copies;
  // A moment a month back, so a time read off either side's own clock
  // instead of the pair's stands out.
  const at = new Date(Date.now() - 30 * 86400000).toISOString();
  const tables = [...new Set([...demoStates.STATES.flatMap((state) => Object.keys(state.needs)),
    'app_collaborators', 'users'])].sort();
  const snapshot = async (pool) => Object.fromEntries(await Promise.all(
    tables.map(async (table) => [table, await tableRows(pool, table)])));
  const before = { base: await snapshot(base.pool), head: await snapshot(head.pool) };
  const result = await demoStates.installDemoStates(
    { base: { ...base.input, at }, head: { ...head.input, at } }, demoStates.STATE_IDS);
  assert.deepEqual(result.skipped, []);
  // What the states wrote on one side: each row they added, and of a row
  // they changed, the columns they changed.
  const written = async (side, pool) => {
    const out = {};
    for (const table of tables) {
      const rows = [];
      for (const [key, row] of await tableRows(pool, table)) {
        const was = before[side][table].get(key);
        if (!was) { rows.push([key, row]); continue; }
        const changed = Object.fromEntries(Object.entries(row)
          .filter(([column, value]) => JSON.stringify(value) !== JSON.stringify(was[column])));
        if (Object.keys(changed).length) rows.push([key, changed]);
      }
      out[table] = rows.sort(([a], [b]) => a.localeCompare(b));
    }
    return out;
  };
  const sides = { base: await written('base', base.pool), head: await written('head', head.pool) };
  // Postgres's own stamps, a column's DEFAULT now(), are each side's own
  // transaction clock: allowed only in such a column, near the real clock,
  // and under a second apart. Everything else is the same on both sides.
  const { rows: defaulted } = await base.pool.query(
    `SELECT table_name || '.' || column_name AS name FROM information_schema.columns
      WHERE table_schema = current_schema() AND column_default ILIKE '%now()%'`);
  // A trigger's NOW() is Postgres's own stamp too: a thread closes when its
  // last open item does (threads_refresh_state), as a state's merged change
  // closes its thread on each side's clock.
  const stampedByPostgres = new Set([...defaulted.map((row) => row.name), 'threads.closed_at']);
  const nearNow = (value) => typeof value === 'string' && /^\d{4}-\d\d-\d\dT/.test(value)
    && Math.abs(Date.parse(value) - Date.now()) < 3600000;
  let compared = 0;
  for (const table of tables) {
    assert.deepEqual(sides.head[table].map(([key]) => key), sides.base[table].map(([key]) => key), table);
    for (const [index, [key, row]] of sides.base[table].entries()) {
      const other = sides.head[table][index][1];
      assert.deepEqual(Object.keys(other), Object.keys(row), `${table} ${key}`);
      for (const [column, value] of Object.entries(row)) {
        compared += 1;
        if (JSON.stringify(value) === JSON.stringify(other[column])) continue;
        assert.ok(stampedByPostgres.has(`${table}.${column}`) && nearNow(value) && nearNow(other[column])
          && Math.abs(Date.parse(value) - Date.parse(other[column])) < 1000,
        `${table}.${column} of ${key} differs between the sides: `
          + `${JSON.stringify(value)} / ${JSON.stringify(other[column])}`);
      }
    }
  }
  assert.ok(compared > 200, `the states wrote what was compared (${compared} values)`);
  // And the times the screens order by are the moment's, not either clock's.
  const { rows: [remix] } = await base.pool.query('SELECT forked_from FROM apps WHERE id = $1', [demoStates.IDS.memberRemix]);
  assert.equal(remix.forked_from.forkedAt, new Date(Date.parse(at) - 2 * 86400000).toISOString());
  // Two moments for one pair are refused.
  await assert.rejects(demoStates.installDemoStates(
    { base: { ...base.input, at }, head: { ...head.input, at: new Date().toISOString() } }, demoStates.STATE_IDS),
  /one moment/);
});

// 25 Nov 2026 (#7145): a live draft open in the column beside the member's
// thread with Homeroom bot, which no copy starts with (only asking the bot
// opens one, and no copy has a model). The rows are the staging live-draft
// seed's, written here on the platform project every copy has.
test('a live draft opens in the column beside the member\'s thread with Homeroom bot', { timeout: 180000 }, async (t) => {
  const copies = await pairOfCopies(t);
  if (!copies) return;
  const { base, head } = copies;
  const id = 'shots-demo-member-bot-live-draft-v1';
  for (const side of [base, head]) {
    assert.ok((await demoStates.inspectDemoStates(side.input)).includes(id), `${side.name} can hold it`);
  }
  const result = await demoStates.installDemoStates({ base: base.input, head: head.input }, [id]);
  assert.deepEqual(result.skipped, []);
  assert.deepEqual(result.installed.map((state) => state.id), [id]);
  // The two copies hold the same draft.
  const draftOf = async (pool) => {
    const member = Number((await pool.query(
      "SELECT id FROM users WHERE username = 'usernode-capture'")).rows[0].id);
    const { rows: [draft] } = await pool.query(
      `SELECT id, session_id, proposal_session_id, state, live_state, edits, root_message_id, base_sha, head_sha,
              proposed_head_sha
         FROM live_drafts WHERE user_id = $1`, [member]);
    return { member, draft };
  };
  const { member, draft } = await draftOf(base.pool);
  assert.deepEqual(
    [Number(draft.session_id), Number(draft.proposal_session_id), draft.state, draft.live_state, draft.edits],
    [demoStates.IDS.liveDraftSession, demoStates.IDS.liveDraftProposal, 'proposed', 'live', 2]);
  assert.deepEqual([draft.base_sha, draft.proposed_head_sha, draft.head_sha],
    ['a'.repeat(40), 'b'.repeat(40), 'c'.repeat(40)]);
  const { draft: otherDraft } = await draftOf(head.pool);
  assert.equal(Number(otherDraft.session_id), Number(draft.session_id));
  // Its two edits, both obviously fake.
  const { rows: edits } = await base.pool.query(
    `SELECT commit_sha, summary, paths FROM live_draft_edits WHERE draft_id = $1 ORDER BY created_at`, [draft.id]);
  assert.deepEqual(edits.map((row) => row.commit_sha), ['b'.repeat(40), 'c'.repeat(40)]);
  assert.ok(edits.every((row) => /^\[shots fixture\] /.test(row.summary)), 'every edit is marked');
  assert.deepEqual(edits.map((row) => row.paths), [['public/index.html'], ['public/index.html']]);
  // The draft is on the thread whose first message is the member's ask.
  const rootId = Number(draft.root_message_id);
  const { rows: [thread] } = await base.pool.query(
    'SELECT kind, app_id FROM private_threads WHERE root_message_id = $1 AND user_id = $2', [rootId, member]);
  assert.equal(thread.kind, 'ask');
  const platformApp = Number((await base.pool.query('SELECT id FROM apps WHERE slug = $1', [SLUG])).rows[0].id);
  assert.equal(Number(thread.app_id), platformApp);
  const { rows: messages } = await base.pool.query(
    `SELECT content, thread_root_id, metadata FROM conversation_messages
      WHERE idempotency_key LIKE 'shots-fixture-hrbot-live-draft-%' ORDER BY id`);
  assert.equal(messages.length, 4);
  assert.ok(messages.every((row) => /^\[shots fixture\] /.test(row.content)), 'every message is marked');
  // The member's two messages and the bot's two replies, all in the ask's
  // thread; the bot's are plain chat answers.
  assert.deepEqual(messages.map((row) => row.metadata.homeroomBot?.kind || null), [null, 'chat', null, 'chat']);
  assert.deepEqual(messages.map((row) => (row.thread_root_id == null ? null : Number(row.thread_root_id))),
    [null, rootId, rootId, rootId]);
  // Read through the code the column uses: the thread's live draft, open
  // because it has edits and its proposal has not ended.
  const live = await liveDrafts.forThread(base.pool, { userId: member, rootId });
  assert.ok(live, 'the thread has an editable draft');
  assert.equal(Number(live.id), Number(draft.id));
  assert.equal(live.state, 'proposed');
  assert.match(result.installed[0].shows[0].path, /^\/#homeroom-bot\/thread\/\d+\/design$/);
  // A second look finds nothing to add: the state's own messages are there.
  for (const side of [base, head]) {
    assert.ok(!(await demoStates.inspectDemoStates(side.input)).includes(id), `${side.name} holds it already`);
  }
  assert.equal((await base.pool.query('SELECT COUNT(*)::int AS n FROM live_drafts')).rows[0].n, 1);
  assert.equal((await base.pool.query(
    "SELECT COUNT(*)::int AS n FROM conversation_messages WHERE idempotency_key LIKE 'shots-fixture-hrbot-live-draft-%'"))
    .rows[0].n, 4);
});

test('the demo states refuse a database that is not the run\'s own', async () => {
  const input = {
    databaseUrl: 'postgres://fixture@db/app_usernode_2d5619', slug: SLUG,
    runId: 'b'.repeat(32), side: 'base', selfAppSlug: SLUG,
  };
  await assert.rejects(demoStates.inspectDemoStates(input), /isolated shots database/);
  await assert.rejects(demoStates.installDemoStates({ base: input, head: { ...input, side: 'head' } },
    demoStates.STATE_IDS), /isolated shots database/);
});
