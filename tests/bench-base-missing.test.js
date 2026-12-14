'use strict';

// A benchmark task whose commit is not in its app's repository cannot
// start: its trial is `base_missing`, never a platform fault, with a reason
// that names the app (services/bench/runner.js baseMissingOf). Runs 346 and
// 347 on Core recorded half of Core as platform faults this way after the
// move off GitHub: every task on an app whose repository was rebuilt with no
// history failed in seconds with "Commit <sha> not found". Here: the
// outcome, how the results count it (kept out of every rate and cost per
// attempt, counted apart, never naming an app to the connector), and what a
// launch reports before anything is spent (services/bench/lane.js
// cannotStartOf). The migration that rewords the trials recorded before, and
// the same reads against the full schema, are in
// tests/bench-base-missing-postgres.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');

const runner = require('../src/services/bench/runner');
const graders = require('../src/services/bench/graders');
const report = require('../src/services/bench/report');
const lane = require('../src/services/bench/lane');
const live = require('../src/services/homeroom-bot-live');
const githubModule = require('../src/services/github');

const BASE = 'b'.repeat(40);
const OTHER = 'e'.repeat(40);
const APP = { id: 9, slug: 'gym-tracker-9de81f', name: 'Gym tracker', repo_url: 'https://git.onhomeroom.com/apps/gym-tracker-9de81f', self_hosted: false };
const REPO = { owner: 'apps', repo: 'gym-tracker-9de81f' };
const USER = { id: 501, username: 'homeroom_bench' };
const BUDGETS = { turnMs: 60_000, buildMs: 60_000, specMs: 60_000 };
const TRIAL = { id: 44, run_id: 3, attempt: 1 };

// Nothing may leave the benchmark, here as in tests/bench-runner.test.js.
function spySideEffects(t) {
  const calls = [];
  for (const [mod, names] of [[live, ['post', 'postOnProposal', 'promoteAsBot']], [githubModule, ['createIssueComment', 'createPR', 'mergePR']]]) {
    for (const name of names) {
      const real = mod[name];
      mod[name] = () => { calls.push(name); return Promise.resolve(null); };
      t.after(() => { mod[name] = real; });
    }
  }
  return calls;
}

// The git host's answer for a commit its copy of the repository does not
// hold (hosted-git.ensureBranchAtSha), for `missing`.
function harness({ missing = BASE, moved = true, movesFail = false } = {}) {
  const queries = [];
  const pool = {
    async query(sql, params) {
      const s = String(sql);
      queries.push({ s, params });
      if (/FROM git_host_moves/.test(s)) {
        if (movesFail) throw new Error('db down');
        return { rows: moved ? [{ '?column?': 1 }] : [] };
      }
      if (/INSERT INTO chat_sessions/.test(s)) return { rows: [{ id: 7001, branch_name: params[2] ?? null, agent_model: params[4] }] };
      return { rows: [], rowCount: 1 };
    },
  };
  const gh = {
    isEnabled: () => true,
    async getBranchSha() { return 'f'.repeat(40); },
    async ensureBranchAtSha(owner, repo, branch, sha) {
      if (sha === missing) throw Object.assign(new Error(`Commit ${sha} not found`), { status: 404 });
    },
    async deleteBenchBranch() { return true; },
  };
  const worker = {
    async ensureWorkerImage() {}, async ensureWorker() { throw new Error('no worker may start for a task that cannot start'); },
    async execInWorker() { throw new Error('no turn may run'); }, async stopTurn() {}, clearPendingStop() {},
  };
  const sessions = { async runCodexAttemptLoop() { throw new Error('no turn may run'); } };
  return {
    pool, queries,
    deps: {
      github: runner.guardedGithub(gh), worker, sessions, activeWorkers: new Set(),
      agentTurn: { async resolveCodexRuntimeContext({ session }) { return { agentModel: session.agent_model }; } },
    },
  };
}

function ctx(h, stage, over = {}) {
  const seed = 'Please work on GitHub issue #12: "Pins drift".';
  return {
    pool: h.pool, config: {}, stage, task: { id: 1, stage, reference: {} },
    snapshot: {
      id: 1, stage, issueNumber: 12, baseSha: BASE, promptHash: null,
      texts: { seed, build_note: 'Pin the markers.' }, thread: { issue: { title: 'Pins drift' } }, extra: { prNumber: 5, canRevise: true },
    },
    model: 'qwen/qwen3.8-flash', user: USER, app: APP, repo: REPO, trial: TRIAL, deps: h.deps, budgets: BUDGETS,
    title: 'Homeroom benchmark: run 3, trial 44', ...over,
  };
}

test('a triage, a DM, a follow-up and a build whose commit is not there could not start, and the reason names the app', async (t) => {
  const side = spySideEffects(t);
  for (const stage of ['triage', 'dm', 'followup', 'build']) {
    const h = harness();
    const out = await runner.runStage(ctx(h, stage, stage === 'dm'
      ? { task: { id: 1, stage, reference: { verdict: 'ready', dm_script: { true_answer: 'Blue', max_turns: 2 } } } }
      : {}));
    assert.equal(out.status, 'base_missing', stage);
    assert.equal(out.error,
      "Could not start: the commit this task is pinned to (bbbbbbbbbbbb) is not in gym-tracker-9de81f's repository on Homeroom's git host. "
      + 'gym-tracker-9de81f moved off GitHub, and this commit did not come across.', stage);
    assert.ok(h.queries.some((q) => /FROM git_host_moves/.test(q.s) && q.params[0] === APP.id), `${stage}: the app's move is read`);
    assert.ok(Number.isFinite(out.duration_ms));
  }
  assert.deepEqual(side, []);
});

test('an app that never moved says only that its repository does not hold the commit; an unreadable move is the same', async () => {
  const notMoved = await runner.runStage(ctx(harness({ moved: false }), 'triage'));
  assert.equal(notMoved.status, 'base_missing');
  assert.equal(notMoved.error, "Could not start: the commit this task is pinned to (bbbbbbbbbbbb) is not in gym-tracker-9de81f's repository.");
  const unread = await runner.runStage(ctx(harness({ movesFail: true }), 'triage'));
  assert.equal(unread.status, 'base_missing', 'a failed read never turns it back into a fault');
  assert.equal(unread.error, notMoved.error);
});

test('only the task\'s own commit, and only that answer, makes it base_missing; anything else stays a platform fault', async () => {
  // Another commit missing (not the one the task pins): a fault.
  const other = { status: 'infra_fail', error: `branch: Commit ${OTHER} not found` };
  assert.equal(await runner.baseMissingOf(ctx(harness(), 'triage'), other), null);
  // Any other branch failure: a fault.
  assert.equal(await runner.baseMissingOf(ctx(harness(), 'triage'), { status: 'infra_fail', error: 'branch: rate limited' }), null);
  assert.equal(await runner.baseMissingOf(ctx(harness(), 'triage'), { status: 'infra_fail', error: `worker: Commit ${BASE} not found` }), null);
  // A model's failure is the model's, whatever it says.
  assert.equal(await runner.baseMissingOf(ctx(harness(), 'triage'), { status: 'model_fail', error: `branch: Commit ${BASE} not found` }), null);
  // A first version's first commit is the run's own: never the task's.
  assert.equal(runner.pinnedCommitOf({ stage: 'first_version', snapshot: { baseSha: BASE } }), null);
  assert.equal(await runner.baseMissingOf(ctx(harness(), 'first_version'), { status: 'infra_fail', error: `branch: Commit ${BASE} not found` }), null);
  // A capture's commit is the task's (taste.inputOf), and a task with no base pins nothing.
  assert.equal(runner.pinnedCommitOf({ stage: 'capture', snapshot: { baseSha: BASE, extra: { sha: OTHER } } }), OTHER);
  assert.equal(runner.pinnedCommitOf({ stage: 'triage', snapshot: { baseSha: null } }), null);
  // A build's own words for the same answer (homeroom-bot-live.js buildAndPropose).
  const built = await runner.baseMissingOf(ctx(harness(), 'build'), { status: 'infra_fail', error: `could not create its branch: Commit ${BASE.toUpperCase()} not found` });
  assert.equal(built.status, 'base_missing');
});

test('the code host is asked a second time: a commit that is there after all, or any other answer, stays a platform fault', async () => {
  const said = { status: 'infra_fail', error: `branch: Commit ${BASE} not found` };
  const asked = (answer) => {
    const h = harness();
    const calls = [];
    h.deps.github = {
      async ensureBranchAtSha(owner, repo, branch, sha) { calls.push({ owner, repo, branch, sha }); return answer(sha); },
    };
    return { h, calls };
  };
  // The fetch that failed once works the second time: the commit was never gone.
  const there = asked(() => ({ created: true }));
  assert.equal(await runner.baseMissingOf(ctx(there.h, 'triage'), said), null);
  assert.deepEqual(there.calls, [{ owner: REPO.owner, repo: REPO.repo, branch: runner.branchFor(TRIAL), sha: BASE }],
    'asked once more, for the trial\'s own branch at the task\'s own commit');
  // The second ask fails some other way: not proof either.
  const down = asked(() => { throw new Error('fetch timed out'); });
  assert.equal(await runner.baseMissingOf(ctx(down.h, 'triage'), said), null);
  const another = asked(() => { throw new Error(`Commit ${OTHER} not found`); });
  assert.equal(await runner.baseMissingOf(ctx(another.h, 'triage'), said), null);
  // The same answer twice is the outcome.
  const gone = asked((sha) => { throw new Error(`Commit ${sha} not found`); });
  assert.equal((await runner.baseMissingOf(ctx(gone.h, 'triage'), said)).status, 'base_missing');
  assert.equal(gone.calls.length, 1);
  // With no code host to ask, nothing is concluded.
  const none = harness();
  none.deps.github = null;
  assert.equal(await runner.baseMissingOf(ctx(none, 'triage'), said), null);
});

test('a trial that could not start is excluded from quality, never graded as a fail', () => {
  assert.equal(graders.finalVerdict({ status: 'base_missing', deterministic: null, grades: [] }), 'excluded');
  assert.equal(graders.finalVerdict({ status: 'base_missing', deterministic: null, grades: [{ grader: 'human', verdict: 'fail', created_at: '2026-12-01', id: 1 }] }), 'excluded');
});

// Run 346's build cell, in small: two tasks built, two could not start.
function trial(id, task, status, extra = {}) {
  return {
    id, task_id: task, status, cost_usd: status === 'base_missing' ? 0 : 1, duration_ms: 1000, appSlug: `app-${task}`,
    final: graders.finalVerdict({ status, deterministic: status === 'ok' ? { pass: true } : null }), stage: 'build', model: 'm', ...extra,
  };
}

test('the results keep a task that could not start out of attempts, cost per attempt and the fault rate, and count it apart', () => {
  const trials = [
    trial(1, 10, 'ok'), trial(2, 11, 'model_fail'), trial(3, 12, 'infra_fail'),
    trial(4, 13, 'base_missing'), trial(5, 14, 'base_missing'), trial(6, 14, 'base_missing'),
  ];
  const row = report.summarize(trials, { stage: 'build', k: 1 });
  assert.equal(row.trials, 6);
  assert.equal(row.baseMissing, 3);
  assert.equal(row.baseMissingTasks, 2);
  assert.equal(row.costPerAttempt, 1, '3 dollars over the 3 trials that started, never over 6');
  assert.equal(row.infraRate, 1 / 3, 'one fault in three attempts');
  assert.equal(row.costPerTask, 1, 'per task: the three that started');
  const c = report.couldNotStart(trials.map((t) => ({ ...t, appSlug: t.task_id === 14 ? 'todo-list-b91765' : 'gym-tracker-9de81f' })));
  assert.deepEqual(c, { trials: 3, tasks: 2, apps: ['gym-tracker-9de81f', 'todo-list-b91765'], startedTasks: 3 });
  // Nothing could not start: the fields are there, at zero.
  const plain = report.summarize(trials.slice(0, 3), { stage: 'build', k: 1 });
  assert.equal(plain.baseMissing, 0);
  assert.equal(plain.costPerAttempt, 1);
  assert.deepEqual(report.couldNotStart(trials.slice(0, 3)), { trials: 0, tasks: 0, apps: [], startedTasks: 3 });
});

test('the connector is told a trial could not start in one fixed sentence that names no app, and what the comparison rests on', () => {
  const trials = [
    { status: 'ok' },
    { status: 'base_missing', error: "Could not start: the commit this task is pinned to (bbbbbbbbbbbb) is not in gym-tracker-9de81f's repository." },
    { status: 'base_missing', error: "Could not start: the commit this task is pinned to (cccccccccccc) is not in todo-list-b91765's repository." },
  ];
  const out = report.statusAndReasons(trials);
  assert.deepEqual(out.statuses, { ok: 1, base_missing: 2 });
  assert.deepEqual(out.failureReasons, [{ status: 'base_missing', reason: report.BASE_MISSING_REASON, count: 2 }]);
  assert.doesNotMatch(JSON.stringify(out), /gym-tracker|todo-list|bbbbbb/);
  assert.equal(report.couldNotStartNote({ trials: 0, tasks: 0, apps: 0, startedTasks: 9 }), null);
  assert.equal(report.couldNotStartNote({ trials: 16, tasks: 8, apps: 8, startedTasks: 2 }),
    "8 tasks on 8 apps could not start (16 trials): the commit each is pinned to is not in its app's repository on Homeroom's git host. "
    + 'They are no attempts: accuracy, pass^k, the paired differences and cost per attempt rest on the 2 tasks that started.');
});

// A plan as planRun makes it: two tasks on two models, one not applicable.
function plan() {
  return {
    task: [1, 1, 2, 2, 3, 3], stage: Array(6).fill('triage'), model: ['a', 'b', 'a', 'b', 'a', 'b'],
    status: ['pending', 'pending', 'pending', 'not_applicable', 'pending', 'pending'],
    est: [0.1, 0.2, 0.1, 0, 0.1, 0.2], likely: [0.05, 0.1, 0.05, 0, 0.05, 0.1],
  };
}

test('a launch reports the tasks that will not start, from the trials so far, in one read, before anything is spent', async () => {
  const queries = [];
  const pool = {
    async query(sql, params) {
      queries.push({ sql: String(sql), params });
      return { rows: [{ task_id: 2, app_slug: 'todo-list-b91765' }, { task_id: 3, app_slug: 'todo-list-b91765' }] };
    },
  };
  const out = await lane.cannotStartOf(pool, plan());
  assert.equal(queries.length, 1, 'one read');
  assert.deepEqual(queries[0].params, [[1, 2, 3]], 'over the tasks that are queued');
  assert.match(queries[0].sql, /status IN \('ok', 'model_fail', 'timeout', 'base_missing'\)/, 'a later trial that started clears it; a fault says nothing');
  assert.match(queries[0].sql, /WHERE last\.status = 'base_missing'/);
  assert.deepEqual(out, {
    tasks: 2, trials: 3, likelyUsd: 0.2, estimateUsd: 0.4,
    apps: [{ slug: 'todo-list-b91765', tasks: 2 }], reason: lane.CANNOT_START_REASON,
  });
  // None: zeros and no reason.
  const none = await lane.cannotStartOf({ async query() { return { rows: [] }; } }, plan());
  assert.deepEqual(none, { tasks: 0, trials: 0, likelyUsd: 0, estimateUsd: 0, apps: [], reason: null });
  // An unreadable history never fails or holds up a launch.
  assert.equal(await lane.cannotStartOf({ async query() { throw new Error('db down'); } }, plan()), null);
});
