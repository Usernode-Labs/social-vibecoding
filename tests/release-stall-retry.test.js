// services/release-watch.js, after a stall is recorded (1 Dec 2026): the one
// automatic retry of a red release run, the request Homeroom bot is given
// once that retry is red too (or cannot be made, or the release is stuck
// where a retry does not reach), the "nobody would notice" rule for a stall
// of commits that change only tests or docs, and an admin's Re-run release.
//
// GitHub is stubbed throughout: the run as listWorkflowRunsForRepo lists it,
// the compare between the running build and the stalled commit, and the
// re-run call itself (deps.rerun, which stands in for the App installation's
// POST .../rerun-failed-jobs).
//
// Run with: node --test tests/release-stall-retry.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

function stub(id, exports) {
  require.cache[id] = { id, filename: id, loaded: true, exports, paths: [] };
}

stub(require.resolve('../src/services/logger'), { info() {}, warn() {}, error() {}, debug() {} });
stub(require.resolve('../src/services/notifications'), {
  createAppHealthNotification: async () => [],
  hydrateAndPush: async () => {},
});
stub(require.resolve('../src/services/events'), {
  EVENT_TYPES: { RELEASE_STALLED: 'release_stalled' },
  record: async () => {},
});
stub(require.resolve('../src/services/github'), {
  parseGithubUrl: (url) => {
    const m = /github\.com\/([^/]+)\/([^/.]+)/.exec(String(url || ''));
    return m ? { owner: m[1], repo: m[2] } : null;
  },
  // No App here: nothing is filed or written unless a test hands its own.
  isEnabled: () => false,
});

const releaseWatch = require('../src/services/release-watch');

const MERGED = '7817d05e0169594c5ad3affea1afd5af51521a5c';
const RUNNING = '741b8f75b9ce10a3c10cb60f4a0f72e5c48bd24c';
const RUN_ID = 35461203746;
const T0 = Date.parse('2026-12-01T18:26:31Z');
const MIN = 60 * 1000;
const HEAD = { sha: MERGED, committedAt: new Date(T0).toISOString(), subject: 'Retry a dropped connection (#2589)' };

// The self-hosted row, with release_stall kept as the database would keep it:
// the record write, and the jsonb merges for the request and an admin's re-run.
function rowPool(initial = null) {
  const row = {
    id: 10, slug: 'usernode-2d5619', self_hosted: true, main_sha: RUNNING,
    repo_url: 'https://github.com/Usernode-Labs/social-vibecoding', release_stall: initial,
  };
  const queries = [];
  return {
    row,
    queries,
    query: async (sql, params = []) => {
      const q = String(sql);
      queries.push({ sql: q, params });
      if (/SET release_head_seen = CASE/.test(q)) return { rows: [{ at: T0 }], rowCount: 1 };
      if (/SET release_stall = \$1 WHERE id = \$2/.test(q)) {
        row.release_stall = JSON.parse(params[0]);
        return { rows: [], rowCount: 1 };
      }
      const same = row.release_stall && String(row.release_stall.sha).toLowerCase() === String(params[1] || '').toLowerCase();
      if (/jsonb_build_object\('request', jsonb_build_object\('claimedAt'/.test(q)) {
        const had = row.release_stall && row.release_stall.request;
        if (!same || (had && !(had.failedAt && !had.number))) return { rows: [], rowCount: 0 };
        row.release_stall = { ...row.release_stall, request: { claimedAt: params[2] } };
        return { rows: [], rowCount: 1 };
      }
      if (/jsonb_build_object\('request', \$3::jsonb\)/.test(q)) {
        if (same) row.release_stall = { ...row.release_stall, request: JSON.parse(params[2]) };
        return { rows: [], rowCount: same ? 1 : 0 };
      }
      if (/jsonb_build_object\('manualRerun', \$3::jsonb\)/.test(q)) {
        if (same) row.release_stall = { ...row.release_stall, manualRerun: JSON.parse(params[2]) };
        return { rows: [], rowCount: same ? 1 : 0 };
      }
      if (/SET release_stall = NULL/.test(q)) {
        const had = !!row.release_stall;
        row.release_stall = null;
        return { rows: [], rowCount: had ? 1 : 0 };
      }
      if (/FROM apps WHERE self_hosted = TRUE/.test(q)) return { rows: [{ ...row }], rowCount: 1 };
      return { rows: [], rowCount: 1 };
    },
  };
}

// The release run as GitHub lists it, and what changed since the running build.
function github(run, files = ['src/services/release-watch.js']) {
  return {
    rest: {
      actions: {
        listWorkflowRunsForRepo: async () => ({ data: { workflow_runs: run ? [{
          id: RUN_ID, name: 'Build Kubernetes images', path: releaseWatch.WORKFLOW_PATH,
          html_url: `https://github.com/Usernode-Labs/social-vibecoding/actions/runs/${RUN_ID}`, ...run,
        }] : [] } }),
        listWorkflowRuns: async () => ({ data: { workflow_runs: [] } }),
      },
      repos: {
        compareCommitsWithBasehead: async ({ basehead }) => {
          assert.equal(basehead, `${RUNNING}...${MERGED}`, 'compared from the running build to the stalled commit');
          return { data: { files: files.map((filename) => ({ filename })) } };
        },
      },
    },
  };
}

const RED = { status: 'completed', conclusion: 'failure', run_attempt: 1, updated_at: new Date(T0 + MIN).toISOString() };
const RERUNNING = { status: 'in_progress', conclusion: null, run_attempt: 2 };
const RED_AGAIN = { status: 'completed', conclusion: 'failure', run_attempt: 2, updated_at: new Date(T0 + 9 * MIN).toISOString() };

function recorder(answer = { outcome: 'requested', status: 201 }) {
  const calls = [];
  return { calls, rerun: async (owner, repo, runId) => { calls.push({ owner, repo, runId }); return answer; } };
}

function filer() {
  const filed = [];
  const fronted = [];
  return {
    filed, fronted,
    fileBotIssue: async (config, pool, app, parsed, request) => { filed.push({ parsed, ...request }); return 7400 + filed.length; },
    front: async (pool, app, n) => { fronted.push(n); },
  };
}

async function tick(pool, run, at, deps, files) {
  return releaseWatch.observe({}, pool, { ...pool.row }, HEAD, { now: at, octokit: github(run, files), deps });
}

test('a red release run is re-run once, and only once, for its commit', async () => {
  const pool = rowPool();
  const gh = recorder();
  const bot = filer();
  const deps = { rerun: gh.rerun, fileBotIssue: bot.fileBotIssue, front: bot.front };

  const first = await tick(pool, RED, T0 + 2 * MIN, deps);
  assert.equal(first.kind, 'workflow_failed');
  assert.deepEqual(gh.calls, [{ owner: 'Usernode-Labs', repo: 'social-vibecoding', runId: RUN_ID }], 'the run\'s failed jobs, re-run');
  assert.equal(pool.row.release_stall.retry.outcome, 'requested');
  assert.equal(pool.row.release_stall.retry.attempt, 1);
  assert.equal(releaseWatch.phaseOf(pool.row.release_stall), 'retrying');
  assert.equal(bot.filed.length, 0, 'nobody is asked while the retry runs');

  // GitHub still shows the red attempt for a tick, then the re-run under way.
  await tick(pool, RED, T0 + 3 * MIN, deps);
  await tick(pool, RERUNNING, T0 + 12 * MIN, deps);
  assert.equal(pool.row.release_stall.kind, 'workflow_running');
  assert.equal(releaseWatch.phaseOf(pool.row.release_stall), 'retrying', 'a running re-run is still the retry');
  assert.equal(gh.calls.length, 1, 'never a second automatic re-run');

  // The re-run is red too: the second failure, and Homeroom bot is asked.
  await tick(pool, RED_AGAIN, T0 + 14 * MIN, deps);
  const record = pool.row.release_stall;
  assert.equal(record.kind, 'workflow_failed');
  assert.ok(record.retry.failedAgainAt, 'the second failure is recorded');
  assert.equal(releaseWatch.phaseOf(record), 'failed_twice');
  assert.equal(gh.calls.length, 1, 'a red re-run is not re-run again');
  assert.equal(bot.filed.length, 1);
  assert.equal(bot.filed[0].title, 'Release failed: PR 2589');
  assert.match(bot.filed[0].body, /failed, Homeroom re-ran its failed jobs once, and it failed again/);
  assert.deepEqual(bot.fronted, [7401], 'at the front of Homeroom bot\'s queue');
  assert.equal(record.request.number, 7401, 'its number is kept on the stall');

  // Later looks file nothing more and re-run nothing more.
  await tick(pool, RED_AGAIN, T0 + 20 * MIN, deps);
  await tick(pool, RED_AGAIN, T0 + 90 * MIN, deps);
  assert.equal(gh.calls.length, 1);
  assert.equal(bot.filed.length, 1, 'one request per stalled commit');
  assert.equal(releaseWatch.describe(pool.row, RUNNING).requestNumber, 7401);
});

test('a 403 from GitHub is recorded, and the request goes out at once', async () => {
  const pool = rowPool();
  const gh = recorder({ outcome: 'forbidden', status: 403, error: 'Resource not accessible by integration' });
  const bot = filer();
  await tick(pool, RED, T0 + 2 * MIN, { rerun: gh.rerun, fileBotIssue: bot.fileBotIssue, front: bot.front });
  const record = pool.row.release_stall;
  assert.equal(record.retry.outcome, 'forbidden');
  assert.equal(record.retry.status, 403);
  assert.equal(releaseWatch.phaseOf(record), 'failed');
  assert.equal(bot.filed.length, 1, 'no retry to wait for');
  assert.equal(bot.filed[0].title, 'Release failed: PR 2589');
  assert.match(bot.filed[0].body, /GitHub answered 403/);
  await tick(pool, RED, T0 + 8 * MIN, { rerun: gh.rerun, fileBotIssue: bot.fileBotIssue, front: bot.front });
  assert.equal(gh.calls.length, 1, 'a refused re-run is not asked for again');
  assert.equal(bot.filed.length, 1);
});

test('the real re-run call: the App\'s POST, and a 403 read as forbidden', async () => {
  const sent = [];
  const ok = await releaseWatch._forTest.rerunFailedJobs('Usernode-Labs', 'social-vibecoding', RUN_ID, {
    writer: { request: async (route, params) => { sent.push([route, params]); return { status: 201 }; } },
  });
  assert.deepEqual(sent, [['POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun-failed-jobs',
    { owner: 'Usernode-Labs', repo: 'social-vibecoding', run_id: RUN_ID }]]);
  assert.equal(ok.outcome, 'requested');
  const refused = await releaseWatch._forTest.rerunFailedJobs('Usernode-Labs', 'social-vibecoding', RUN_ID, {
    writer: { request: async () => { throw Object.assign(new Error('Resource not accessible by integration'), { status: 403 }); } },
  });
  assert.deepEqual([refused.outcome, refused.status], ['forbidden', 403]);
  const readOnly = await releaseWatch._forTest.rerunFailedJobs('Usernode-Labs', 'social-vibecoding', RUN_ID, {
    writer: { request: async () => { throw Object.assign(new Error('GitHub read client refuses writes'), { code: 'github_read_only' }); } },
  });
  assert.equal(readOnly.outcome, 'unavailable');
});

test('stuck after a green run, or no run at all: Homeroom bot is asked once, without a retry', async () => {
  for (const [run, title, phase] of [
    [{ status: 'completed', conclusion: 'success', updated_at: new Date(T0 + 2 * MIN).toISOString() }, 'Release stuck: PR 2589', 'stuck'],
    [null, 'Release failed: PR 2589', 'unknown'],
  ]) {
    const pool = rowPool();
    const gh = recorder();
    const bot = filer();
    const deps = { rerun: gh.rerun, fileBotIssue: bot.fileBotIssue, front: bot.front };
    await tick(pool, run, T0 + 25 * MIN, deps);
    await tick(pool, run, T0 + 30 * MIN, deps);
    assert.equal(releaseWatch.phaseOf(pool.row.release_stall), phase);
    assert.equal(gh.calls.length, 0, `${phase}: a re-run does not reach it`);
    assert.deepEqual(bot.filed.map((f) => f.title), [title], phase);
  }
});

test('a stall of tests-only commits is retried, but files nothing and is invisible', async () => {
  const pool = rowPool();
  const gh = recorder({ outcome: 'forbidden', status: 403 });
  const bot = filer();
  await tick(pool, RED, T0 + 2 * MIN, { rerun: gh.rerun, fileBotIssue: bot.fileBotIssue, front: bot.front },
    ['tests/release-watch.test.js', 'docs/kubernetes-operations.md', 'README.md']);
  const record = pool.row.release_stall;
  assert.equal(record.invisible, true);
  assert.equal(gh.calls.length, 1, 'the retry still runs');
  assert.equal(releaseWatch.phaseOf(record), 'invisible');
  assert.equal(bot.filed.length, 0, 'nobody would notice: no request');
  assert.equal(releaseWatch.describe(pool.row, RUNNING).invisible, true);
});

test('the invisibility rule: only tests, docs and top-level notes do not ship', () => {
  const { shipsNothing } = releaseWatch;
  assert.equal(shipsNothing(['tests/a.test.js', 'tests/fixtures/x.json']), true);
  assert.equal(shipsNothing(['docs/plans/a.md', 'AGENTS.md', 'CLAUDE.md', '.agents/skills/x/SKILL.md', '.claude/settings.json']), true);
  assert.equal(shipsNothing(['tests/a.test.js', 'src/services/release-watch.js']), false, 'one shipping file is enough');
  assert.equal(shipsNothing(['src/prompts/homeroom-bot-triage.md']), false, 'a prompt is behaviour');
  assert.equal(shipsNothing(['docs/legal/privacy-notice-v1.1.md']), false, 'the site serves the legal pages');
  assert.equal(shipsNothing(['frontend/locales/en/project.json']), false);
  assert.equal(shipsNothing([]), false, 'an empty list proves nothing');
  assert.equal(shipsNothing(null), false);
});

test('the stall clears: Homeroom bot\'s request says so and is closed', async () => {
  const pool = rowPool({ sha: MERGED, prNumber: 2589, kind: 'workflow_failed', request: { number: 7401 } });
  const done = [];
  const fakeGithub = {
    createIssueComment: async (owner, repo, n, body) => { done.push(['comment', n, body]); },
    closeIssue: async (owner, repo, n) => { done.push(['close', n]); },
  };
  stub(require.resolve('../src/services/work-state'), { touched: async () => {} });
  pool.row.main_sha = MERGED;
  const out = await releaseWatch.converged({}, pool, { ...pool.row }, { deps: { github: fakeGithub } });
  assert.equal(out.cleared, true);
  assert.equal(out.closedRequest, true);
  assert.equal(done[0][0], 'comment');
  assert.match(done[0][2], /The release caught up: 7817d05 is running now and carries PR 2589/);
  assert.deepEqual(done[1], ['close', 7401]);
  assert.ok(pool.queries.some((q) => /UPDATE issues SET status = 'closed'/.test(q.sql)));
});

test('an admin\'s Re-run release re-runs the recorded run and keeps the attempt', async () => {
  const pool = rowPool({ sha: MERGED, prNumber: 2589, kind: 'workflow_failed', runId: RUN_ID });
  const gh = recorder();
  const out = await releaseWatch.rerunNow(pool, { userId: 3, now: T0, deps: { rerun: gh.rerun } });
  assert.deepEqual(out, { ok: true, outcome: 'requested' });
  assert.deepEqual(gh.calls, [{ owner: 'Usernode-Labs', repo: 'social-vibecoding', runId: RUN_ID }]);
  assert.equal(pool.row.release_stall.manualRerun.by, 3);
  assert.equal(pool.row.release_stall.retry, undefined, 'never counted as the automatic one');

  const refused = await releaseWatch.rerunNow(rowPool({ sha: MERGED, kind: 'workflow_failed', runId: RUN_ID }),
    { userId: 3, deps: { rerun: recorder({ outcome: 'forbidden', status: 403 }).rerun } });
  assert.equal(refused.code, 'forbidden');
  const none = await releaseWatch.rerunNow(rowPool(null), { userId: 3 });
  assert.equal(none.status, 404);
  const noRun = await releaseWatch.rerunNow(rowPool({ sha: MERGED, kind: 'unknown' }), { userId: 3 });
  assert.equal(noRun.code, 'no_run');
});

test('phaseOf: every phase, from the record alone', () => {
  const { phaseOf } = releaseWatch;
  const asked = { outcome: 'requested', at: 'x' };
  assert.equal(phaseOf({ kind: 'workflow_failed', retry: asked }), 'retrying');
  assert.equal(phaseOf({ kind: 'workflow_running', retry: asked }), 'retrying');
  assert.equal(phaseOf({ kind: 'workflow_running' }), 'slow');
  assert.equal(phaseOf({ kind: 'workflow_failed', retry: { ...asked, failedAgainAt: 'y' } }), 'failed_twice');
  assert.equal(phaseOf({ kind: 'workflow_failed', retry: { outcome: 'forbidden' } }), 'failed');
  assert.equal(phaseOf({ kind: 'workflow_failed' }), 'failed', 'an older record with no retry');
  assert.equal(phaseOf({ kind: 'rollout_missing' }), 'stuck');
  assert.equal(phaseOf({ kind: 'unknown' }), 'unknown');
  assert.equal(phaseOf({ kind: 'workflow_failed', invisible: true, retry: asked }), 'invisible');
  assert.equal(phaseOf(null), null);
});
