'use strict';

// The pair of throwaway PostgreSQL copies the shots demo-state tests build.
// Moved here so the checks can live in three files, each with its own
// Node test-runner limit (see tests/shots-demo-states-postgres.test.js).
// The memo state below is per process, so each test file gets its own
// template and its own pair, and each calls cleanupPair in its own after().

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { Pool } = require('pg');
const dbManager = require('../../src/services/db-manager');
const shotsFixtures = require('../../src/services/shots-fixtures');

// app-view.js as the browser runs it, signed in as `user`, for a request's
// chip and buttons (the harness tests/issue-inprogress-render.test.js uses).
function loadAppView(user) {
  const sandbox = {
    console,
    relTime: () => 'just now',
    // The language runtime's global, as the shell publishes it.
    PlatformI18n: require('./platform-i18n').englishPlatformI18n(),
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
  const source = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'js', 'app-view.js'), 'utf8');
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
  const poolModule = require('../../src/db/pool');
  const original = poolModule.getPool;
  poolModule.getPool = () => pool;
  let router;
  try {
    for (const file of ['../../src/routes/topochain/public', '../../src/middleware/topochain-auth']) {
      delete require.cache[require.resolve(file)];
    }
    // #5807: with a secret, as a deployment has, so rows carry `row_ref`.
    router = require('../../src/routes/topochain/public').topochainPublicRoutes({
      sessionSecret: 'shots-demo-row-ref-secret',
    });
  } finally {
    poolModule.getPool = original;
  }
  const express = require('express');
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
  // #7441: the staging boot seed's own row-pictures fixture
  // (src/db/migrate.js, seedStagingRowPictures), as every copy holds it. The
  // close-up state reads its four desktop stills and points new rows at their
  // media, so a copy with them can hold it and a copy without skips it. Its
  // app belongs to the fake `staging-demo-user` here, not the member the boot
  // seed makes it for: the close-up state reads no app row, and this copy's
  // allowance assertion below counts the member's own projects.
  const hex = (label) => crypto.createHash('sha256').update(label).digest('hex');
  const runId = '999999950'.padEnd(32, 'f');
  await pool.query(
    `INSERT INTO apps (id, name, slug, status, collab_visibility, view_visibility, created_by)
     SELECT 900196, 'Staging demo: row pictures', 'staging-demo-row-pictures', 'running', 'members', 'public', id
       FROM users WHERE username = 'staging-demo-user'`
  );
  await pool.query(
    `INSERT INTO chat_sessions
       (id, app_id, user_id, branch_name, session_title, pr_title, pr_number, status, reviewed_head_sha,
        shots_state, shots_run_id)
     SELECT 999999950, 900196, u.id, 'staging-fixture/row-pictures-edit-pencil',
            '[Staging demo] A pencil to rename a card', '[Staging demo] A pencil to rename a card', 900196,
            'promoted', $1, 'verified', $2
       FROM users u WHERE u.username = 'usernode-capture'`,
    [`${'e'.repeat(39)}0`, runId]
  );
  const rowPicturesIntent = {
    version: 1,
    impact: 'ui',
    rationale: 'Staging demo: a small pencil button beside the card title.',
    stories: [{
      id: 'edit-pencil',
      claim: 'Staging demo: a small pencil button sits beside the card title.',
      persona: 'member',
      viewports: [{ name: 'desktop', width: 1280, height: 800 }],
      intent: {
        startPath: '/',
        steps: ['Open the project page'],
        checkpoint: 'The pencil button is beside the card title',
        focus: 'The pencil button',
        baseState: 'not_present',
        animation: 'none',
      },
    }],
  };
  const rowPicturesVerdict = {
    passed: true, mode: 'shots', runs: 1,
    stories: [{ id: 'edit-pencil', status: 'ready', files: 4 }],
  };
  await pool.query(
    `INSERT INTO shot_runs
       (id, session_id, base_sha, head_sha, plan_hash, intent, hard_verdict, trace_summary,
        state, trigger, started_at, completed_at)
     VALUES ($1, 999999950, $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb, 'verified', 'staging-fixture',
             NOW() - INTERVAL '1 day', NOW() - INTERVAL '1 day')`,
    [runId, '1'.repeat(40), `${'e'.repeat(39)}0`, hex('staging-row-pictures:plan'),
      JSON.stringify(rowPicturesIntent), JSON.stringify(rowPicturesVerdict),
      JSON.stringify({ cleanupComplete: true })]
  );
  for (const side of ['base', 'head']) {
    for (const theme of ['light', 'dark']) {
      const label = `staging-row-pictures:edit-pencil:${side}:${theme}`;
      const sha = hex(`${label}:sha`);
      const denseSha = hex(`${label}:dense-sha`);
      const objectKey = `media/sha256/${sha}`;
      const denseObjectKey = `media/sha256/${denseSha}`;
      await pool.query('INSERT INTO media_objects (object_key) VALUES ($1), ($2)', [objectKey, denseObjectKey]);
      await pool.query(
        `INSERT INTO shot_artifacts
           (id, run_id, story_id, viewport, side, variant, media, content_type, object_key,
            width, height, bytes, sha256, theme, density,
            dense_object_key, dense_width, dense_height, dense_bytes, dense_sha256)
         VALUES ($1, $2, 'edit-pencil', 'desktop', $3, 'context', 'png', 'image/png', $4,
                 1280, 800, 4096, $5, $6, 3, $7, 3840, 2400, 8192, $8)`,
        [hex(label).slice(0, 32), runId, side, objectKey, sha, theme, denseObjectKey, denseSha]
      );
    }
  }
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
        await pool.query(fs.readFileSync(require.resolve('../../src/db/schema.sql'), 'utf8'));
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
  await side.pool.query(fs.readFileSync(require.resolve('../../src/db/schema.sql'), 'utf8'));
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

async function pairOfCopies(t, { reset = true } = {}) {
  const copies = await makePairOnce();
  if (!copies) {
    t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check');
    return null;
  }
  // The first test takes the pair as it was made; every later one starts from
  // the same fresh state by rebuilding both copies' schemas in place, unless
  // it asks for reset: false and shares what earlier tests in its file set up.
  if (reset && pairUsed) {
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
// Each test file calls this in its own top-level after(cleanupPair).
async function cleanupPair() {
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
}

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

module.exports = {
  DSN, SLUG, CONNECT, TIMEOUTS,
  within, seedCopy, ensureTemplate, dropCopy, seedSide, resetSide,
  makePairOnce, pairOfCopies, cleanupPair, tableRows, loadAppView, serveStandings,
};
