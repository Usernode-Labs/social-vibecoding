'use strict';

// Main watch — the safety net under direct merges.
//
// A proposal's checks judge its own head against the main of the time
// (services/check-admission.js). Under direct-merge lanes it then merges as
// it stands, so every merge lands a tree that nobody has run the checks
// against AS A WHOLE: two proposals that each pass alone can fail together,
// and the old bring-up-to-date-then-re-check step that used to catch that
// is gone on purpose — it cost a worker sync and a full re-run per sibling
// per merge (#2100's thundering herd).
//
// So the check moves to where the whole tree exists: after each merge, the
// repo's own unit suite runs once more on the merge commit. Green is the
// common case and costs one container that nobody waits on. Red PAUSES the
// app's merges — the merge gate's main_healthy step refuses every proposal
// until a fix lands (the next merge that comes back green) or an admin
// resumes them (POST /api/apps/:slug/main-check/resume, an explicit "I know").
// Nothing is rolled back and nothing is blamed: the culprit is whatever
// landed since the last green, which the group can see.
//
// Three refinements, each from a pause that should not have happened or
// should not have been felt:
//
//   * A first red is provisional. Suites have flaky tests, and one such
//     test paused the platform's merges for an afternoon while main was in
//     fact fine. So the first red re-runs the suite once on the same
//     commit before anyone is told main is broken: green on the re-run is
//     recorded as passing (the flake is kept in the detail); red again is a
//     confirmed failure. Merges pause during the re-run — a genuine red
//     must not let untested merges through for five more minutes — but the
//     board says "checking", not "broken". MAIN_WATCH_CONFIRM=0 turns the
//     re-run off.
//
//   * The pause is a fact of its own. main_check_paused_sha holds the red
//     commit the pause is about and is cleared by exactly two things: a
//     green verdict, or an admin's resume. A later run that could not
//     happen ('error') leaves it alone — a run that says nothing about
//     main cannot lift a pause either.
//
//   * A pause holds back what the red could be hiding, not everything.
//     The gate lets a proposal through while paused when its head is level
//     with main, merges clean, and its own checks — the same unit suite —
//     passed on that exact tree: its merge is the fix candidate, and its
//     verdict re-tests main. Everything else waits. (services/votes.js,
//     the main_healthy gate.)
//
// And three from the nine pauses of 26 September to 10 October 2026, every
// one of which an admin ended by hand:
//
//   * A paused main asks again by itself (the main-check machine's
//     deadline). A red that a
//     re-run could not confirm is retried within minutes; a confirmed red
//     is re-run every quarter hour, up to MAIN_WATCH_RECHECKS times, and a
//     green one lifts the pause like any green. Twice, a flaky test's red
//     stood for hours because the confirming re-run never happened.
//
//   * A test that failed and then passed on the same commit is remembered
//     as flaky (main_test_flakes), and a request to fix it is filed for the
//     app. A red whose failures are ALL such tests, named in full, is
//     recorded but pauses nothing: it says nothing new about the code.
//
//   * The verdict keeps the failing tests by name (`failingTests`), from
//     the suite's own recap of them at the end of its output.
//
// Only the unit suite. The dapp.json assertions need a built preview of
// main, which is production itself; a red production is caught by the
// deploy's own health check and the rollback that follows it.
//
// On the platform's own app, a merge that lands a tree the suite already
// passed copies that pass. A squash merge of a proposal level with main is
// the proposal's own tree under a new commit, tested minutes earlier: 15 of
// 73 main runs from 16 to 18 Oct 2026 (unit-suite-reuse.js findTreePass).
// Only for the repository whose tests were audited not to read the commit
// (treeReuseAudited), only a first run, only while main is not paused (the
// main-check machine's `reuse`), and the verdict's detail says so
// (`reused`: the run, proposal, commit and tree).
//
// The flow is the main-check workflow machine's (src/workflow/main-check/,
// which applies these rules): this module keeps the suite's run
// (runMainSuite) and the flake and fix filings, as its work's I/O, and the
// readers of the state it projects on the apps row (main_check_*; describe,
// mergePause). A run for an older commit cannot overwrite the verdict for a
// newer one: the machine keeps only the current run's.
//
// A run takes a slot in the checks queue (services/checks-queue.js) before
// its Job exists, like a proposal's run: first in line, with a slot of its
// own besides the proposals' cap, because it gates every merge on the app
// and its suite runs against a Postgres in its own pod. One app's runs go
// one at a time (checks-queue.js planAdmission): a newer merge's run waits
// for the one under way, so a burst of merges is that run and then one run
// of the newest commit, never four suites of one main side by side (9 Dec
// 2026). A run still waiting when a newer merge claims the row leaves the
// line; nobody would read it.
// A run already running when a newer merge claims the row runs on, because
// a superseded green is still read (main-red-fix.js takes the newest green
// before a red to tell which merges broke main), unless its verdict is one
// nobody reads, or it has barely started and the newest merge's run waits
// behind it: then it is stopped, and its slot freed once its Jobs' Pods
// have ended (watchVerdict).

const crypto = require('crypto');
const log = require('./logger');
const unitSuite = require('./unit-suite');
const unitSuiteRow = require('./unit-suite-row');
const checkRuns = require('./check-runs');
const checksQueue = require('./checks-queue');

// How many failing tests a verdict keeps by name, in its detail.
const MAX_FAILING_TESTS = 20;
// A red is taken for flaky tests only when it named this few: a dozen
// tests failing and then passing is the run's environment, not each test.
const MAX_FLAKES_PER_RED = 3;
// A flake is known for this long after it was last seen.
const FLAKE_MEMORY_DAYS = 30;
// One request per flaky test per this many days, and none while the last
// one is still open.
const FLAKE_REQUEST_DAYS = 14;

// The flow's own switches (MAIN_WATCH_ENABLED, _CONFIRM, _RECHECKS,
// _RECHECK_MS, _CONFIRM_RETRY_MS) are the main-check machine's
// (src/workflow/main-check/machine.ts depsFromEnv).

// File a request for each newly flaky test. On by default.
function flakeRequestsEnabled() {
  const v = String(process.env.MAIN_WATCH_FLAKE_REQUESTS ?? '1').trim().toLowerCase();
  return !(v === '0' || v === 'false' || v === 'off');
}

// The rules' one parser, as the main-check machine's own claim reads it.
const { parseRepoAddress: parseRepo } = require('../workflow/rules/github-url.ts');

function sameSha(a, b) {
  return !!a && !!b && String(a).toLowerCase() === String(b).toLowerCase();
}

// The first failing test's name out of a unit-suite failureReason
// (services/unit-suite.js failureDetail joins its parts with ` | `). The
// reason groups failures by file —
// `tests/sessions.test.js (2): shared-sessions returns linked_issues per row; … | # tests …`
// — and a reason stored before that change lists raw TAP lines —
// `not ok 6972 - shared-sessions returns linked_issues per row | # tests …`;
// both are read. Null when the reason names no test (a setup failure, a
// killed run, a file whose names did not fit), so callers fall back to the
// whole reason.
function firstFailingTest(failureReason) {
  for (const part of String(failureReason || '').split(' | ')) {
    // The old form first: its prefix is unambiguous, and a test name in it
    // may itself contain `(2): `.
    const m = part.trim().match(/^not ok\s+\d+\s*-?\s*(.+)$/);
    if (m) {
      const name = m[1].replace(/\s+#\s*(SKIP|TODO).*$/i, '').trim();
      if (name) return name.slice(0, 200);
      continue;
    }
    const grouped = part.trim().match(/^\S.*? \(\d+\): (.+)$/);
    if (!grouped) continue;
    const name = grouped[1].split('; ')[0].replace(/…$/, '').trim();
    if (name) return name.slice(0, 200);
  }
  return null;
}

// A row's main-watch block, in the shape the API serializes. Never throws
// and is correct on a row that predates the columns (state null: never run).
function describe(appRow) {
  const a = appRow || {};
  const state = a.main_check_state || null;
  const sha = a.main_check_sha || null;
  const resumedSha = a.main_check_resumed_sha || null;
  // The pause is its own column. A row from before it existed (the ALTER
  // runs at boot, the backfill right after) still answers the old way: red
  // at a sha the admin has not resumed.
  const pausedSha = a.main_check_paused_sha !== undefined
    ? (a.main_check_paused_sha || null)
    : ((state === 'failing' || state === 'confirming') && !!sha && !sameSha(resumedSha, sha) ? sha : null);
  const detail = a.main_check_detail && typeof a.main_check_detail === 'object' ? a.main_check_detail : null;
  return {
    state,
    sha,
    at: a.main_check_at ? new Date(a.main_check_at).toISOString() : null,
    detail,
    resumedSha,
    pausedSha,
    paused: !!pausedSha,
    // 'confirming': a first red is being re-run; the pause is provisional.
    confirming: state === 'confirming',
    failingTest: detail ? firstFailingTest(detail.failureReason) : null,
  };
}

// Where the fix for a red stands, as the banner on every project's page says
// it (frontend/src/features/dev-board/main-pause-store.ts): one of six steps,
// read off the fix request's stored work state (services/work-state.js), the
// same row its own page and Homeroom bot's tab draw, so the banner never says
// something the request's page does not.
//
//   planning   Homeroom bot is reading it or writing the plan
//   building   it is building the fix (`since`: when the build started)
//   checking   the fix's checks are running
//   vote       the fix is up for a vote, or approved and on its way in
//   merged     the fix has merged; main is being checked again
//   stuck      the bot handed it back, stopped, or the request closed unfixed
//
// Pure: the step of a stored row, or null when there is no row.
function fixStepOf(work) {
  if (!work || !work.stage) return null;
  const change = work.change && typeof work.change === 'object' ? work.change : null;
  const merged = (change && change.status === 'merged')
    || work.stage === 'live'
    || (work.stage === 'closed' && !!(work.doneBy && (work.doneBy.prNumber || work.doneBy.sessionId)));
  if (merged) return 'merged';
  switch (work.stage) {
    case 'reading':
    case 'planning': return 'planning';
    case 'building': return 'building';
    case 'checking': return 'checking';
    case 'up_for_vote':
    case 'going_live': return 'vote';
    default: return 'stuck';
  }
}

// The fix block mergePause carries when asked (`{ fix: true }`): the step,
// since when, and the change that carries the fix. Never throws: a request
// whose standing cannot be read answers null and the banner says only that
// merges are paused.
async function fixOf(pool, appId, requestNumber) {
  if (!pool || appId == null || !Number.isInteger(requestNumber) || requestNumber <= 0) return null;
  try {
    const workState = require('./work-state');
    await workState.ensure(pool, [{ appId: Number(appId), issueNumber: requestNumber }]);
    const work = (await workState.forRequests(pool, appId, [requestNumber])).get(requestNumber) || null;
    const step = fixStepOf(work);
    if (!step) return null;
    const change = work.change && typeof work.change === 'object' ? work.change : null;
    return {
      step,
      since: work.since || null,
      changeId: change && Number(change.id) > 0 ? Number(change.id) : null,
      prNumber: change && Number(change.number) > 0 ? Number(change.number) : null,
      voteOpen: !!work.voteOpen,
    };
  } catch (err) {
    log.warn('main-watch', 'fix standing read failed; not naming it', { appId, requestNumber, err: err.message });
    return null;
  }
}

/**
 * Is this app's merging paused by a red main? With `{ fix: true }` (the
 * board's read, routes/votes.js), a confirmed pause also carries where the
 * fix request stands (`fix`, fixOf); the merge gate does not ask for it.
 */
async function mergePause(pool, appId, { fix = false } = {}) {
  if (!pool || appId == null) return { paused: false, state: null };
  try {
    const { rows } = await pool.query(
      `SELECT main_check_state, main_check_sha, main_check_at, main_check_detail,
              main_check_resumed_sha, main_check_paused_sha
         FROM apps WHERE id = $1`,
      [appId]
    );
    const verdict = describe(rows[0]);
    // #6288: the request main watch filed for this red, so a change failing
    // only main's tests can point at the fix that will make it green again.
    // Nothing to name while main is not red, and none filed yet answers null.
    const redSha = verdict.paused ? (verdict.pausedSha || verdict.sha) : null;
    if (redSha) {
      try {
        const { rows: filed } = await pool.query(
          `SELECT issue_number FROM main_red_requests
            WHERE app_id = $1 AND red_sha = $2 AND issue_number IS NOT NULL
            LIMIT 1`,
          [appId, String(redSha).toLowerCase()]
        );
        verdict.requestNumber = filed[0] ? Number(filed[0].issue_number) : null;
        // Only a confirmed red names its fix: a first red being re-run shows
        // no banner, and nothing was filed for it yet.
        if (fix) verdict.fix = verdict.confirming ? null : await fixOf(pool, appId, verdict.requestNumber);
      } catch (err) {
        log.warn('main-watch', 'red request read failed; not naming it', { appId, err: err.message });
        verdict.requestNumber = null;
      }
    }
    return verdict;
  } catch (err) {
    // An unreadable row must not wedge every merge on the app; the pause is
    // a safety net, and a net that cannot be read is not a net that caught
    // something.
    log.warn('main-watch', 'pause read failed; not pausing', { appId, err: err.message });
    return { paused: false, state: null, error: err.message };
  }
}

// The verdict a run produced, from the unit-suite row. 'error' is a run
// that could not happen — its Job could not be created, the clone or the
// install failed (the row's `couldNotRun`, unit-suite.js notRunOutcome),
// output that never reached a test, or a runner killed at its deadline —
// and says nothing about main, so it pauses nothing. A verdict about the
// code is 'passing' or 'failing'.
//
// A red keeps its failing tests by name (`failingTests`, `{ file, test }`)
// and whether those are all of them (`failingTestsComplete`); the tests'
// excerpts ride beside the verdict for a flake request, never stored.
function classify(outcome) {
  if (!outcome || !outcome.row) return { state: 'skipped', detail: { reason: 'no runnable test script' } };
  const row = outcome.row;
  const named = outcome.failingTests && Array.isArray(outcome.failingTests.tests) ? outcome.failingTests : null;
  const detail = {
    ...(row.summary ? { summary: row.summary } : {}),
    ...(row.failureReason ? { failureReason: row.failureReason } : {}),
    ...(row.status !== 'pass' && named && named.tests.length ? {
      failingTests: named.tests.slice(0, MAX_FAILING_TESTS)
        .map((t) => ({ file: t.file || null, test: String(t.test || '') })),
      failingTestsComplete: !!named.complete && named.tests.length <= MAX_FAILING_TESTS,
    } : {}),
  };
  if (row.status === 'pass') return { state: 'passing', detail };
  // A suite that never reached `npm test`: it could not run at all, or its
  // install failed (`setupFailed`, unit-suite.js INSTALL_FAILURES). Neither
  // has ever paused merges.
  if (unitSuiteRow.isNotRunRow(row) || row.setupFailed === true) return { state: 'error', detail };
  const reason = String(row.failureReason || '');
  if (/^Suite setup failed/.test(reason) || /^Suite run exceeded/.test(reason)) {
    return { state: 'error', detail };
  }
  const excerpts = Array.isArray(row.failureDetails) ? row.failureDetails : [];
  return { state: 'failing', detail, ...(excerpts.length ? { excerpts } : {}) };
}

// Is `mergeSha` still the merge the app's row is about? A run waiting for
// its slot asks each time it polls; any doubt answers yes, so a read that
// fails never drops a run.
async function stillTheMerge(pool, appId, mergeSha) {
  try {
    const { rows } = await pool.query('SELECT main_check_sha FROM apps WHERE id = $1', [appId]);
    return !rows[0] || sameSha(rows[0].main_check_sha, mergeSha);
  } catch {
    return true;
  }
}

// The run's slot in the checks queue, on the cluster where its Job would run
// (the unit suite runs where the workers do). Resolves `{ superseded,
// release }`: superseded when a newer merge claimed the row while this one
// waited; `release` gives the slot back. Never throws, and fails open: a
// queue that cannot be joined lets the run go, as before the queue existed.
async function takeSlot(config, pool, app, mergeSha, { onRunId = null, signal = null } = {}) {
  const none = { superseded: false, runId: null, release: async () => {} };
  if (config?.workerRuntime !== 'kubernetes' || !checksQueue.isEnabled()) return none;
  const runId = crypto.randomUUID();
  const place = await checksQueue.enqueue(pool, {
    runId, kind: 'main', appId: app.id, commitSha: mergeSha, manifest: { kind: 'main' },
  });
  if (!place) return none;
  const stopHeartbeat = checkRuns.startHeartbeat(pool, runId);
  const release = async () => { stopHeartbeat(); await checkRuns.finish(pool, runId); };
  let slot;
  try {
    // The run's name, kept by the caller (the main-check machine's work
    // checkpoints it) before its Jobs exist: an attempt after a crash adopts them.
    if (onRunId) await onRunId(runId);
    slot = await checksQueue.waitForSlot(pool, {
      runId, signal, stillWanted: () => stillTheMerge(pool, app.id, mergeSha),
    });
  } catch (err) {
    // Its checkpoint or its wait aborted (a lost lease): the row goes, or
    // one app's next run would wait behind a run that never starts.
    await release().catch(() => {});
    throw err;
  }
  if (slot.outcome === 'superseded') {
    await release();
    log.info('main-watch', 'Left the checks queue: a newer merge took the row', {
      appId: app.id, sha: mergeSha, waitedMs: slot.waitedMs,
    });
    return { superseded: true, runId: null, release: async () => {} };
  }
  if (slot.waitedMs >= checksQueue.POLL_MS) {
    log.info('main-watch', 'Checks slot granted', { appId: app.id, sha: mergeSha, waitedMs: slot.waitedMs });
  }
  // `keep()`: a run whose Jobs may still be on the cluster leaves its row
  // counted until their deadline (check-runs.linger), heartbeat stopped.
  return { superseded: false, runId, release, keep: stopHeartbeat };
}

// ── A run whose verdict nobody reads ─────────────────────────────────────
//
// Of 42 verdicts on the platform's main on 23 Nov 2026, 25 were of runs a
// newer merge had already taken the row from (34 of 69 on 18 Nov). A run
// that had its slot ran to the end, its Job using a checks slot proposals
// wait for, and the machine kept its verdict only as superseded. What reads
// such a verdict (looked at 23 Nov 2026):
//
//   * main-red-fix.suspectsFor reads every passing verdict, superseded ones
//     too, to find the newest green before a confirmed red: the merges after
//     it are the suspects the fix request names. A superseded first run or
//     confirmation may be that green, so it runs on.
//   * the proposal-pipeline topic's "Reds that passed on a re-run"
//     (topic-figures.js) counts main's reds and flakes, superseded ones too.
//     It is a measurement, a floor by its own account, and decides nothing.
//   * the pause (mergePause, main_check_paused_sha), the fix request, the
//     flake records (main_test_flakes) and disjointReds are the current
//     run's alone: a superseded verdict changes none of them.
//
// So a run the row was taken from stops only when its verdict cannot be
// read (verdictUnread):
//
//   'recheck'      it is a recheck: the machine throws a superseded
//                  recheck's verdict away (main-check machine.ts reported);
//   'newer_green'  a run claimed after it has already passed (a verdict not
//                  superseded, recorded since this run started): its green
//                  can never be the newest before a red, and stored after
//                  the newer one it would be read first and widen the
//                  suspects. The tip copying a pass of its tree
//                  (unit-suite-reuse.js) is the common way.
//
//   'newer_waiting' a run for the newer commit the row is about waits for
//                  this one's slot (one run per app at a time,
//                  checks-queue.js planAdmission), and this one has run for
//                  less than MAIN_WATCH_PREEMPT_MS: the newest commit's
//                  verdict is the one every gate reads, and a run barely
//                  started is cheaper to drop than to wait for. Its green
//                  could have narrowed a later red's suspects by its one
//                  merge; that is the price. A run past the window runs on,
//                  and once a run has given way no other run of the app
//                  does until a verdict is stored (or an hour has passed),
//                  so merges that keep coming can never starve main of a
//                  verdict.
//
// Every stop keeps the app's slot until the run's Pods have ended
// (watchVerdict), so a stopped run never overlaps the one after it.
//
// The run for the commit the row is about is never stopped, nor one this
// process does not hold: the stop takes the run's check_runs row only from
// its own owner, so a run another process adopted (adoptRun's claim) is that
// process's. Its verdict is 'superseded', which the machine stores nothing
// for, as for a run that left the line.

// How often a running main run asks whether its verdict is still read.
function stopPollMs() {
  return Math.max(100, Number(process.env.MAIN_WATCH_STOP_POLL_MS) || 15_000);
}

// How long a run under way may be dropped for a newer merge's run waiting
// behind it (verdictUnread 'newer_waiting'), counted from its admission.
// 0 never drops one.
function preemptMs() {
  const raw = process.env.MAIN_WATCH_PREEMPT_MS;
  if (raw == null || String(raw).trim() === '') return 60_000;
  const n = Number.parseInt(raw, 10);
  // An hour at most: the run is far past its start by then, and the value
  // stays within the SQL int it is read as.
  return Number.isFinite(n) && n >= 0 ? Math.min(n, 3_600_000) : 60_000;
}

// Why nobody reads this run's verdict any more, or null while somebody may.
// `runId` is its checks-queue row, whose start is when the run began.
async function verdictUnread(pool, appId, { sha, phase, runId }) {
  const { rows: [r] } = await pool.query(
    `SELECT a.main_check_sha,
            EXISTS (SELECT 1 FROM main_watch_verdicts v JOIN check_runs cr ON cr.run_id = $3
                     WHERE v.app_id = a.id AND v.state = 'passing' AND v.superseded = FALSE
                       AND v.sha <> $2 AND v.created_at >= cr.started_at) AS newer_green,
            (EXISTS (SELECT 1 FROM check_runs cr
                      WHERE cr.run_id = $3
                        AND COALESCE(cr.admitted_at, cr.started_at) >= NOW() - ($4::int * INTERVAL '1 millisecond'))
             AND NOT EXISTS (SELECT 1 FROM events e
                              WHERE e.event_type = 'main_check_stopped' AND e.app_id = a.id
                                AND e.metadata->>'why' = 'newer_waiting'
                                AND e.created_at >= NOW() - INTERVAL '1 hour'
                                AND e.created_at > COALESCE((SELECT MAX(v.created_at) FROM main_watch_verdicts v
                                                              WHERE v.app_id = a.id), '-infinity'::timestamptz))
             AND EXISTS (SELECT 1 FROM check_runs w
                          WHERE w.kind = 'main' AND w.app_id = a.id AND w.run_id <> $3
                            AND w.admitted_at IS NULL
                            AND LOWER(w.commit_sha) = LOWER(a.main_check_sha)
                            AND w.heartbeat_at >= NOW() - ($5::int * INTERVAL '1 millisecond'))) AS newer_waiting
       FROM apps a WHERE a.id = $1`,
    [appId, String(sha).toLowerCase(), runId, preemptMs(), Math.round(checkRuns.ORPHAN_MS)]
  );
  // The row is about this commit (or cannot be read): its verdict is the one.
  if (!r || !r.main_check_sha || sameSha(r.main_check_sha, sha)) return null;
  if (phase === 'recheck') return { why: 'recheck', tipSha: r.main_check_sha };
  if (r.newer_green === true) return { why: 'newer_green', tipSha: r.main_check_sha };
  if (r.newer_waiting === true) return { why: 'newer_waiting', tipSha: r.main_check_sha };
  return null;
}

// How long a stop waits for the run's runner to return (its in-flight Job
// creations settled) before it stops the run's Jobs regardless.
const RUNNER_SETTLE_MS = 60_000;

// Watch a run that holds its slot, and stop it once its verdict is unread.
// The stop keeps the app's slot until the run is over on the cluster, since
// one app's runs go one at a time: it records the stop (which the next
// 'newer_waiting' decision reads), aborts `signal` so the suite's runner
// returns, waits for the runner (a Job it was creating then exists, and is
// found), stops the run's Jobs and waits for their Pods to end (a minute at
// most, then a background delete), and only then takes the queue row from
// its owner (this process) in one compare-and-swap and frees the slot. The
// row stays heartbeated until then, so no adopter takes the run meanwhile.
// A read that fails stops nothing. `follow(promise)` hands the watch the
// runner; `end()` stops the watch; `stopped()` says whether it stopped the
// run; `drained()` resolves once a stop under way has finished.
function watchVerdict(config, pool, app, { sha, phase = null, runId, everyMs = stopPollMs() }) {
  const controller = new AbortController();
  const startedAt = Date.now();
  let ended = false;
  let busy = false;
  let stopped = null;
  let stopping = null;
  let runner = null;
  let lingering = false;
  // Wait for the runner to return, a minute at most; true when it has.
  const settle = async () => {
    if (!runner) return true;
    let timer = null;
    const done = await Promise.race([
      Promise.resolve(runner).then(() => true, () => true),
      new Promise((resolve) => { timer = setTimeout(() => resolve(false), RUNNER_SETTLE_MS); }),
    ]);
    clearTimeout(timer);
    return done;
  };
  const stop = async (unread) => {
    const { rows: [mine] } = await pool.query(
      'UPDATE check_runs SET heartbeat_at = NOW() WHERE run_id = $1 AND owner = $2 RETURNING run_id', [runId, checkRuns.selfOwner()]);
    // Gone already (the run settled meanwhile), or another process's now.
    if (!mine || ended) return;
    const ranMs = Date.now() - startedAt;
    const metadata = { runId, sha: String(sha).toLowerCase(), tipSha: String(unread.tipSha).toLowerCase(), phase, why: unread.why, ranMs };
    // Recorded before anything stops, as events.record would write it but
    // with its failure reported: the next decision to give way reads it, so
    // a run that cannot record giving way does not give way.
    try {
      await pool.query(
        `INSERT INTO events (user_id, app_id, session_id, event_type, metadata)
         VALUES ($1, $2, $3, $4, $5::jsonb)`,
        [null, app.id, null, require('./events').EVENT_TYPES.MAIN_CHECK_STOPPED, JSON.stringify(metadata)]);
    } catch (err) {
      if (unread.why === 'newer_waiting') throw err;
      log.warn('main-watch', 'Could not record a stopped check of main (non-fatal)', { appId: app.id, runId, err: err.message });
    }
    stopped = unread;
    log.info('main-watch', 'Stopping a check of main nobody would read', {
      appId: app.id, slug: app.slug, runId, sha, tipSha: unread.tipSha, phase, why: unread.why, ranMs,
    });
    controller.abort(new Error(unread.why === 'newer_waiting'
      ? 'The newest merge\'s check of main is waiting for this one\'s slot'
      : 'A newer merge made this check of main one nobody reads'));
    const kubernetes = require('./kubernetes');
    let over = false;
    try {
      // The runner first (two minutes at most): a Job whose creation was in
      // flight exists once it has returned, and the scan below finds it.
      const settled = (await settle()) || (await settle());
      await kubernetes.cancelPreviewChecks(config, mainSessionId(app), runId);
      over = settled;
    } catch (err) {
      log.warn('main-watch', 'A stopped check of main did not end in time (non-fatal)', { appId: app.id, runId, err: err.message });
    }
    if (!over) {
      // Not known to have ended: its row stays counted, holding the app's
      // turn, until its Jobs' deadline (check-runs.linger, checks-queue.js
      // `lingering`; a row whose linger mark failed is held the same way
      // once its heartbeat stops), and its Jobs are deleted in the background.
      log.warn('main-watch', 'A stopped check of main is held until its Jobs\' deadline', { appId: app.id, runId });
      await kubernetes.deleteRunCheckJobs(config, { sessionId: mainSessionId(app), previewRunId: runId }).catch(() => {});
      await checkRuns.linger(pool, runId);
      lingering = true;
      return;
    }
    await pool.query('DELETE FROM check_runs WHERE run_id = $1 AND owner = $2', [runId, checkRuns.selfOwner()]);
    checksQueue.slotFreed();
  };
  const tick = async () => {
    if (ended || busy || stopped) return;
    busy = true;
    try {
      const unread = await verdictUnread(pool, app.id, { sha, phase, runId });
      if (!unread || ended) return;
      stopping = stop(unread);
      await stopping;
    } catch (err) {
      log.warn('main-watch', 'Could not tell whether a check of main is still read (non-fatal)', {
        appId: app.id, runId, err: err.message,
      });
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(tick, everyMs);
  if (typeof timer.unref === 'function') timer.unref();
  return {
    signal: controller.signal,
    follow: (promise) => { runner = promise; },
    stopped: () => !!stopped,
    drained: () => (stopping ? stopping.catch(() => {}) : Promise.resolve()),
    // The stop left the run's row counted until its Jobs' deadline.
    lingering: () => lingering,
    end: () => { ended = true; clearInterval(timer); },
  };
}

// One run of the suite on the merge commit, as a verdict. Never throws: a
// runner that could not be reached is an 'error' verdict. 'superseded' is a
// run that never started because a newer merge took the row while it
// waited for its slot, or one stopped because a newer merge made its
// verdict one nobody reads (watchVerdict); the machine stores nothing for it.
// `phase` is the machine's for the run ('first', 'confirm', 'recheck').
async function runSuite(config, pool, app, parsed, mergeSha, { adopt = null, onRunId = null, signal = null, reuse = false, phase = null } = {}) {
  let slot = null;
  let watch = null;
  try {
    if (adopt) {
      const adopted = await adoptRun(config, pool, app, mergeSha, adopt);
      if (adopted) return adopted;
    }
    // A merge that landed a tree whose suite already passed (the proposal
    // head it squashed, minutes ago) copies that pass: no slot, no Jobs, and
    // a verdict at once (services/unit-suite-reuse.js findTreePass). Only
    // when the machine allows it (`reuse`: a first run while main is not
    // paused); the verdict's detail names the pass it copied (`reused`).
    if (reuse) {
      // Only the platform's own app on its audited repository; bounded and
      // cancelled with the run. A lookup that fails, is slow or throws runs
      // the suite (it never throws; this keeps a throw from becoming an
      // 'error' verdict all the same).
      const copied = await unitSuite.reusableTreePass({
        config, pool, appId: app.id, framework: app.framework, appSlug: app.slug, repoOwner: parsed.owner, repoName: parsed.repo,
        commitSha: mergeSha, signal,
      }).catch(() => null);
      if (copied) {
        log.info('main-watch', 'Unit suite reused from an earlier pass of the same tree', {
          appId: app.id, sha: mergeSha, from: copied.reused,
        });
        const verdict = classify(copied);
        return { ...verdict, detail: { ...verdict.detail, reused: copied.reused } };
      }
    }
    slot = await takeSlot(config, pool, app, mergeSha, { onRunId, signal });
    if (slot.superseded) return { state: 'superseded', detail: {} };
    // Its Jobs hold a slot from here: watched for a newer merge that makes
    // its verdict one nobody reads.
    if (slot.runId) watch = watchVerdict(config, pool, app, { sha: mergeSha, phase, runId: slot.runId });
    const running = unitSuite.maybeRunUnitSuite({
      framework: app.framework,
      config, pool, appId: app.id,
      // Not a proposal's run: named for the app so a session's own cleanup
      // (kubernetes.cancelPreviewChecks matches on `s<sessionId>-`) cannot
      // take it down, and so the container name is stable per app.
      sessionId: mainSessionId(app),
      // The Jobs carry the queue row's run id, so a process that takes over
      // after this one dies finds them (adoptRun).
      ...(slot.runId ? { previewRunId: slot.runId } : {}),
      ...(watch ? { signal: watch.signal } : {}),
      repoOwner: parsed.owner, repoName: parsed.repo, ref: mergeSha, prNumber: null,
    });
    watch?.follow(running);
    const outcome = await running;
    if (watch?.stopped()) return { state: 'superseded', detail: {} };
    return classify(outcome);
  } catch (err) {
    if (watch?.stopped()) return { state: 'superseded', detail: {} };
    return { state: 'error', detail: { failureReason: String(err && err.message || err).slice(0, 600) } };
  } finally {
    watch?.end();
    // A run giving way holds its slot until its Pods have stopped.
    await watch?.drained();
    if (slot && watch?.lingering()) slot.keep();
    else if (slot) await slot.release().catch(() => {});
    // The test-durations baseline, read at the merge commit: past a tenth of
    // the test files with no entry or a placeholder, one low-priority request
    // asks for a refresh. Never a failure, never a pause, and never throws.
    await checkBaselineRefresh(config, pool, app, parsed, mergeSha).catch(() => {});
  }
}

const mainSessionId = (app) => `main-${app.id}`;

// How long past the suite's own timeout a run's Jobs are waited on when
// adopted, as the proposal harvest waits (check-harvest.js).
const ADOPT_SLACK_MS = 2 * 60 * 1000;

/**
 * Take over a run whose process died: its Jobs go on on the cluster, so
 * wait for them and read the verdict from their logs, as the proposal
 * harvest does (check-harvest.adopt), rather than start the suite again.
 * A release restarts the platform, and a run it caught used to hold main
 * in 'running' or 'confirming' until it was 12 minutes stale and then ran
 * from the start (12 Oct 2026: 13 minutes on one confirmation). `dead` is
 * the queue row ({ runId, owner }) the main-check machine's work kept or adopted. Resolves a
 * verdict as runSuite does, 'superseded' when another process took it
 * first, or null when there is nothing to adopt and the suite must run
 * again. Never throws.
 *
 * The queue row is cleared only by the adopter that claimed it. One that
 * lost the claim leaves it alone: the winner heartbeats that row while its
 * Jobs run, and the row is the queue slot they hold (checks-queue.js).
 */
async function adoptRun(config, pool, app, mergeSha, dead) {
  if (config?.workerRuntime !== 'kubernetes' || !dead || !dead.runId) return null;
  const kubernetes = require('./kubernetes');
  const harvest = require('./check-harvest');
  const sessionId = mainSessionId(app);
  let stopHeartbeat = () => {};
  let claimed = false;
  try {
    if (!(await checkRuns.claim(pool, dead.runId, dead.owner))) return { state: 'superseded', detail: {} };
    claimed = true;
    stopHeartbeat = checkRuns.startHeartbeat(pool, dead.runId);
    const jobs = await kubernetes.findCheckJobs(config, { sessionId, previewRunId: dead.runId });
    const unitJobs = Array.isArray(jobs.unitSuites) && jobs.unitSuites.length
      ? jobs.unitSuites : (jobs.unitSuite ? [jobs.unitSuite] : []);
    const shards = Number(jobs.unitShards) || 1;
    if (!unitJobs.length || unitJobs.length < shards) {
      log.info('main-watch', 'Interrupted run left no Jobs to read; running the suite again', {
        appId: app.id, sha: mergeSha, runId: dead.runId, jobs: unitJobs.length, shards,
      });
      return null;
    }
    log.info('main-watch', 'Adopting an interrupted run\'s Jobs', {
      appId: app.id, slug: app.slug, sha: mergeSha, runId: dead.runId, jobs: unitJobs.length,
      states: unitJobs.map((j) => j.state),
    });
    const results = await Promise.all(unitJobs.map((job) => kubernetes.collectCheckJob(config, {
      name: job.name, kind: 'unit-suite',
      timeoutMs: unitSuite.UNIT_SUITE_TIMEOUT_MS + ADOPT_SLACK_MS, maxBuffer: unitSuite.UNIT_SUITE_MAX_BUFFER,
    })));
    const unit = harvest.joinUnitResults(results, shards);
    if (!unit || !(unit.state === 'succeeded' || unit.state === 'failed')) {
      log.info('main-watch', 'Interrupted run\'s Jobs could not be read; running the suite again', {
        appId: app.id, sha: mergeSha, runId: dead.runId, state: unit ? unit.state : null,
      });
      return null;
    }
    let graduated = false;
    try {
      graduated = (await require('./check-history').loadGraduated(pool, app.id, { sessionId }))
        .has(unitSuite.suiteIdentity(app.framework).checkKey);
    } catch { /* advisory on any doubt, as a live run */ }
    const outcome = await unitSuite.outcomeFromLog({
      pool, appId: app.id, framework: app.framework, sessionId, succeeded: unit.state === 'succeeded',
      stdout: unit.stdout, stderr: unit.stderr, timedOut: unit.timedOut, exitCode: unit.exitCode, graduated,
      podStart: unit.podStart || null, shardNotRun: !!unit.shardNotRun, notRun: unit.notRun || null,
    });
    kubernetes.deleteSettledCheckJobs(config, { sessionId, previewRunId: dead.runId }).catch(() => {});
    return classify(outcome);
  } catch (err) {
    log.warn('main-watch', 'Could not adopt an interrupted run (non-fatal); running the suite again', {
      appId: app.id, sha: mergeSha, err: err.message,
    });
    return null;
  } finally {
    stopHeartbeat();
    if (claimed) await checkRuns.finish(pool, dead.runId).catch(() => {});
  }
}

// ── Flaky tests ──────────────────────────────────────────────────────────
//
// A test that failed on a commit and then passed on the same commit failed
// for a reason outside the code: it is flaky. main_test_flakes remembers it
// per app, and a red made only of such tests stops pausing merges. Twelve
// first reds of 26 September to 10 October 2026 were flakes the confirming
// re-run cleared, and three more paused merges for hours.

const testKey = (t) => `${t.file || ''}\u0000${t.test}`;

// Record the tests of each red that a green on the same commit showed to
// be flaky, then file a request for each. A red counts only when it named
// all of its failures and no more than MAX_FLAKES_PER_RED of them. Never
// throws; returns the tests recorded.
// `file: false` records them only (the main-check machine's work files each
// request as a step of its own).
async function noteFlakes(config, pool, app, mergeSha, reds, excerpts = [], { file = true } = {}) {
  const tests = new Map();
  for (const red of reds) {
    const named = red && Array.isArray(red.failingTests) ? red.failingTests : [];
    if (!named.length || red.failingTestsComplete !== true || named.length > MAX_FLAKES_PER_RED) continue;
    for (const t of named) tests.set(testKey(t), t);
  }
  const recorded = [];
  for (const t of tests.values()) {
    try {
      await pool.query(
        `INSERT INTO main_test_flakes (app_id, file, test, last_sha)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (app_id, file, test) DO UPDATE
           SET seen_count = main_test_flakes.seen_count + 1, last_seen_at = NOW(), last_sha = EXCLUDED.last_sha`,
        [app.id, t.file || '', t.test, mergeSha]
      );
      recorded.push(t);
    } catch (err) {
      log.warn('main-watch', 'flake record failed (non-fatal)', { appId: app.id, test: t.test, err: err.message });
    }
  }
  if (recorded.length) {
    log.info('main-watch', 'Recorded flaky tests', {
      appId: app.id, slug: app.slug, sha: mergeSha, tests: recorded.map((t) => t.test),
    });
    if (file) await fileFlakeRequests(config, pool, app, recorded, { mergeSha, excerpts });
  }
  return recorded;
}

async function fileFlakeRequests(config, pool, app, tests, { mergeSha, excerpts = [] } = {}) {
  const filed = [];
  for (const t of tests) {
    const excerpt = (excerpts.find((d) => d && d.test === t.test && (d.file || null) === (t.file || null)) || {}).excerpt;
    const n = await fileFlakeRequest(config, pool, app, t, { mergeSha, excerpt });
    if (n) filed.push(n);
  }
  return filed;
}

// A fence longer than any run of backticks in `text`.
function fenceFor(text) {
  const longest = (String(text).match(/`+/g) || []).reduce((n, run) => Math.max(n, run.length), 0);
  return '`'.repeat(Math.max(3, longest + 1));
}

function flakeRequestText(t, { mergeSha, seenCount, firstSeenAt, excerpt }) {
  const name = t.test.length > 120 ? `${t.test.slice(0, 119)}…` : t.test;
  const where = t.file ? ` in \`${t.file}\`` : '';
  const since = firstSeenAt ? new Date(firstSeenAt).toISOString().slice(0, 10) : null;
  const lines = [
    `The test "${t.test}"${where} failed on main and then passed on the same commit`
      + `${mergeSha ? ` (${String(mergeSha).slice(0, 9)})` : ''}, so its result does not depend only on the code.`,
    '',
    `- Seen flaking on main ${seenCount === 1 ? 'once' : `${seenCount} times`}${since ? `, first on ${since}` : ''}.`,
    '- While it stays flaky, a red main whose only failures are known flaky tests is recorded but does not pause merges.',
    '- The fix is to make the test deterministic: find what it waits on or races (time, timers, ordering, a shared resource) and remove the dependence.',
  ];
  if (excerpt) {
    const text = String(excerpt).slice(0, 1500);
    const fence = fenceFor(text);
    lines.push('', 'What it printed when it failed:', '', `${fence}text`, text, fence);
  }
  lines.push('', '---', 'Filed by Homeroom\'s main watch, which re-runs main\'s unit suite after every merge.');
  return { title: `Flaky test: ${name}`, body: lines.join('\n') };
}

// A request on the app's repo, filed as Homeroom bot: the GitHub issue, its
// row, and the notices a person's request gets. Resolves the issue number;
// throws when the issue could not be filed. Shared with the request to fix a
// red main (services/main-red-fix.js).
async function fileBotIssue(config, pool, app, parsed, { title, body }) {
  const github = require('./github');
  const bot = require('./homeroom-bot');
  const botUser = await bot.ensureBotUser(pool, config);
  const created = await github.createIssue(parsed.owner, parsed.repo, {
    title, body: typeof github.safeMention === 'function' ? github.safeMention(body) : body,
  });
  const issueNumber = Number(created && created.number);
  if (!Number.isInteger(issueNumber) || issueNumber <= 0) throw new Error('invalid issue number');
  const { rows } = await pool.query(
    `INSERT INTO issues (app_id, github_issue_number, title, description, kind, payload, created_by)
     VALUES ($1, $2, $3, $4, 'general', '{}', $5) RETURNING id`,
    [app.id, issueNumber, title, body, botUser.id]
  );
  try {
    require('./notifications').notifyIssueFiled?.(pool, {
      appId: app.id, issueNumber, authorId: botUser.id, text: `${title}\n\n${body}`,
    });
  } catch {}
  try {
    require('./ws').pushIssueUpdate?.({ action: 'created', appSlug: app.slug, appId: app.id, issueId: rows[0]?.id, kind: 'general' });
  } catch {}
  try { bot.noteIssueActivity?.({ appId: app.id, issueNumber, reason: 'created' }); } catch {}
  return issueNumber;
}

// One request for a flaky test, filed as Homeroom bot: at most once per
// FLAKE_REQUEST_DAYS, and never while the last one is still open. The
// request_filed_at claim keeps two processes from filing the same one.
// Never throws; returns the issue number, or null.
// A request this claim already filed: its number on the claimed row, or the
// bot's request of that title filed since the claim (a process that died
// between filing and recording the number). Null when there is none.
async function filedSince(pool, appId, title, since) {
  const { rows: [r] } = await pool.query(
    `SELECT github_issue_number FROM issues
      WHERE app_id = $1 AND kind = 'general' AND title = $2 AND created_at >= $3::timestamptz
      ORDER BY id LIMIT 1`, [appId, title, since]);
  return r ? Number(r.github_issue_number) : null;
}

// `claimedBy` (the main-check machine's work): the work item taking the
// claim, written with it, so the attempt after a crash at any point carries
// its own claim on rather than find the test claimed and file nothing. A
// claim clears the last request's number: the number on a row is always
// its current claim's. `strict`: a failure (after giving the claim back)
// throws, for the work to retry.
async function fileFlakeRequest(config, pool, app, t, { mergeSha = null, excerpt = '', claimedBy = null, strict = false } = {}) {
  if (!flakeRequestsEnabled()) return null;
  const parsed = parseRepo(app.repo_url);
  const github = require('./github');
  if (!parsed || !github.isEnabled()) return null;
  const key = [app.id, t.file || '', t.test];
  const by = claimedBy == null ? null : String(claimedBy);
  let claimed;
  try {
    if (by) {
      // This work's own claim, still standing: carried on.
      ({ rows: claimed } = await pool.query(
        `SELECT seen_count, first_seen_at, request_filed_at::text AS claimed_at, request_issue_number FROM main_test_flakes
          WHERE app_id = $1 AND file = $2 AND test = $3 AND request_claimed_by = $4 AND request_filed_at IS NOT NULL`, [...key, by]));
      if (claimed.length && claimed[0].request_issue_number) return Number(claimed[0].request_issue_number);
      if (claimed.length) {
        const title = flakeRequestText(t, { mergeSha, seenCount: 1, firstSeenAt: null, excerpt: '' }).title;
        const found = await filedSince(pool, app.id, title, claimed[0].claimed_at);
        if (found) {
          await pool.query('UPDATE main_test_flakes SET request_issue_number = $4 WHERE app_id = $1 AND file = $2 AND test = $3', [...key, found]);
          return found;
        }
      }
    }
    if (!claimed || !claimed.length) {
      ({ rows: claimed } = await pool.query(
        `UPDATE main_test_flakes f
            SET request_filed_at = NOW(), request_issue_number = NULL, request_claimed_by = $5
          WHERE f.app_id = $1 AND f.file = $2 AND f.test = $3
            AND (f.request_filed_at IS NULL OR f.request_filed_at < NOW() - ($4::int * interval '1 day'))
            AND NOT EXISTS (
              SELECT 1 FROM issues i
               WHERE i.app_id = f.app_id AND i.github_issue_number = f.request_issue_number
                 AND i.status = 'open')
        RETURNING f.seen_count, f.first_seen_at`,
        [...key, FLAKE_REQUEST_DAYS, by]
      ));
    }
  } catch (err) {
    if (strict) throw err;
    log.warn('main-watch', 'flake request claim failed (non-fatal)', { appId: app.id, test: t.test, err: err.message });
    return null;
  }
  if (!claimed || !claimed.length) return null;
  try {
    const { title, body } = flakeRequestText(t, {
      mergeSha, seenCount: Number(claimed[0].seen_count) || 1, firstSeenAt: claimed[0].first_seen_at, excerpt,
    });
    const issueNumber = await fileBotIssue(config, pool, app, parsed, { title, body });
    await pool.query(
      'UPDATE main_test_flakes SET request_issue_number = $4 WHERE app_id = $1 AND file = $2 AND test = $3',
      [...key, issueNumber]
    );
    log.info('main-watch', 'Filed a request for a flaky test', { appId: app.id, slug: app.slug, issueNumber, test: t.test });
    return issueNumber;
  } catch (err) {
    log.warn('main-watch', 'flake request failed (non-fatal)', { appId: app.id, test: t.test, err: err.message });
    await pool.query(
      'UPDATE main_test_flakes SET request_filed_at = NULL, request_claimed_by = NULL WHERE app_id = $1 AND file = $2 AND test = $3',
      key
    ).catch(() => {});
    if (strict) throw err;
    return null;
  }
}

// ── The test-durations baseline ──────────────────────────────────────────
//
// The baseline (tests/baselines/test-durations.json) only balances the unit
// suite across its shards (scripts/test-shard-plan.js): a file it does not
// know is planned at defaultSeconds, so a missing entry costs a little
// balance, never a place. The guard that reads it
// (tests/test-shard-plan.test.js) prints a diagnostic and does not fail, so
// main never goes red over it. To keep it from going stale, one low-priority
// request asks for a refresh when missing plus placeholder entries pass
// BASELINE_REFRESH_SHARE of the test files, and no second one is filed while
// the last is open or inside its window.

// Missing plus placeholder entries past this share of the test files ask for
// a refresh. Below it, the imbalance is too small to pay a request for.
const BASELINE_REFRESH_SHARE = 0.1;
// A refresh request is a housekeeping ask: one per this many days.
const BASELINE_REQUEST_DAYS = 30;
const BASELINE_FILE = 'tests/baselines/test-durations.json';
const BASELINE_REQUEST_TITLE = 'Refresh the test-durations baseline';

// File the baseline refresh request. On by default.
function baselineRequestsEnabled() {
  const v = String(process.env.MAIN_WATCH_BASELINE_REQUESTS ?? '1').trim().toLowerCase();
  return !(v === '0' || v === 'false' || v === 'off');
}

/** Is the baseline stale enough to ask for a refresh? Pure. */
function baselineNeedsRefresh({ missing = 0, unmeasured = 0, total = 0 } = {}) {
  const count = (v) => (Array.isArray(v) ? v.length : Number(v) || 0);
  const files = count(total);
  if (files <= 0) return false;
  return count(missing) + count(unmeasured) > files * BASELINE_REFRESH_SHARE;
}

/**
 * The baseline's gaps at `sha`, read from the repo: `{ total, missing,
 * unmeasured }`, or null when there is nothing readable to judge. `deps`
 * stands in for GitHub in tests. Throws when the repository cannot be read.
 */
async function baselineGapsAt({ parsed, sha }, deps = null) {
  const github = deps || require('./github');
  const listing = await github.listRepoFiles(parsed.owner, parsed.repo, sha);
  if (!listing || listing.truncated) return null;
  const files = listing.files.map((f) => f.path).filter((p) => /^tests\/[^/]+\.test\.js$/.test(p || '')).sort();
  if (!files.length) return null;
  const text = await github.getFileContent(parsed.owner, parsed.repo, BASELINE_FILE, sha);
  if (typeof text !== 'string') return null;
  const raw = JSON.parse(text);
  // A broken baseline is a real error, never a gap to file a request about.
  if (!raw || raw.version !== 1 || !(Number(raw.defaultSeconds) > 0)) {
    throw new Error(`${BASELINE_FILE} is not a version 1 durations baseline`);
  }
  const gaps = require('../../scripts/test-shard-plan').baselineGaps(files, raw);
  return { total: files.length, missing: gaps.missing, unmeasured: gaps.unmeasured };
}

/** The request's title and body. Pure. */
function baselineRequestText({ total, missing = [], unmeasured = [] }) {
  const lines = [
    `tests/baselines/test-durations.json is ${missing.length + unmeasured.length} of ${total} test files out of date.`,
    'The baseline only balances the unit suite across its shards, so this never fails a check: a file it does not know is planned at the default time and still runs.',
    '',
    '### What to do',
    '- In the worker image (8 CPUs, PostgreSQL up), run `npm run test:durations` to measure every file and replace the placeholders with real times.',
    '- If a full run is too long, `npm run test:durations -- --add <files>` gives the new files a default entry, which is enough to keep the plan even.',
  ];
  if (missing.length) {
    lines.push('', `### No entry at all (${missing.length})`, ...missing.slice(0, 40).map((f) => `- \`${f}\``));
    if (missing.length > 40) lines.push(`- …and ${missing.length - 40} more`);
    lines.push('', 'Add them with:', '', '```',
      missing.length > 40 ? 'npm run test:durations -- --add' : `npm run test:durations -- --add ${missing.join(',')}`,
      '```');
  }
  if (unmeasured.length) {
    lines.push('', `### Placeholder durations (${unmeasured.length})`, ...unmeasured.slice(0, 40).map((f) => `- \`${f}\``));
    if (unmeasured.length > 40) lines.push(`- …and ${unmeasured.length - 40} more`);
  }
  lines.push('', '---', 'Filed by Homeroom\'s main watch, which reads the baseline after a unit-suite run on main.');
  return { title: BASELINE_REQUEST_TITLE, body: lines.join('\n') };
}

/**
 * File the refresh request when the gaps pass the share, unless one is open
 * for the app already or the last was filed inside the window. Resolves the
 * issue number, or null. Never throws unless `strict`.
 */
async function fileBaselineRefreshRequest(config, pool, app, gaps, { fileBotIssue, strict = false } = {}) {
  if (!baselineRequestsEnabled() || !pool || !app || !fileBotIssue) return null;
  if (!baselineNeedsRefresh(gaps)) return null;
  const parsed = parseRepo(app.repo_url);
  if (!parsed) return null;
  try {
    // Claimed by the request itself: one open at a time, and one per window.
    const { rows } = await pool.query(
      `SELECT github_issue_number, status, created_at FROM issues
        WHERE app_id = $1 AND kind = 'general' AND title = $2
        ORDER BY id DESC LIMIT 1`, [app.id, BASELINE_REQUEST_TITLE]);
    const last = rows[0];
    if (last && (last.status === 'open'
      || (last.created_at && Date.now() - new Date(last.created_at).getTime() < BASELINE_REQUEST_DAYS * 86400000))) {
      return null;
    }
  } catch (err) {
    if (strict) throw err;
    log.warn('main-watch', 'baseline request claim failed (non-fatal)', { appId: app.id, err: err.message });
    return null;
  }
  const { title, body } = baselineRequestText(gaps);
  try {
    const issueNumber = await fileBotIssue(config, pool, app, parsed, { title, body });
    log.info('main-watch', 'Filed a request to refresh the test-durations baseline', {
      appId: app.id, slug: app.slug, issueNumber,
      missing: gaps.missing.length, unmeasured: gaps.unmeasured.length, total: gaps.total,
    });
    return issueNumber;
  } catch (err) {
    if (strict) throw err;
    log.warn('main-watch', 'baseline request failed (non-fatal)', { appId: app.id, err: err.message });
    return null;
  }
}

/**
 * Read the baseline at `sha` and file the refresh request if it asks for one.
 * Never throws unless `strict`. Resolves the issue number, or null.
 */
async function checkBaselineRefresh(config, pool, app, parsed, sha, { strict = false, deps = null, fileBotIssue = null } = {}) {
  if (!baselineRequestsEnabled() || !pool || !app || !parsed || !sha) return null;
  try {
    if (!deps && !require('./github').isEnabled()) return null;
    const gaps = await baselineGapsAt({ parsed, sha }, deps);
    if (!gaps) return null;
    return await fileBaselineRefreshRequest(config, pool, app, gaps, { fileBotIssue, strict });
  } catch (err) {
    if (strict) throw err;
    log.warn('main-watch', 'baseline gap check failed (non-fatal)', { appId: app.id, sha, err: err.message });
    return null;
  }
}

// One run of the suite on `sha` for the main-check machine's main.suite work
// (src/workflow/main-check/): `onRunId` is told the checks-queue row's run id
// before its Jobs exist, and an attempt after a crash passes it back
// (`resumeRunId`) to read the dead run's Jobs rather than run the suite
// again, once the dead process's row is still there. Resolves a verdict
// (classify); never throws.
//
// `reuse`: the machine allows this run to copy a pass of the merge's tree
// (runSuite). Anything but `true` runs the suite. `phase` is the machine's
// for the run: a superseded recheck's verdict is read by nobody
// (watchVerdict).
async function runMainSuite(config, pool, { app, sha, resumeRunId = null, onRunId = null, signal = null, reuse = false, phase = null } = {}) {
  const parsed = parseRepo(app && app.repo_url);
  if (!parsed) return { state: 'skipped', detail: { reason: 'no repository' } };
  let adopt = null;
  if (resumeRunId) {
    try {
      const { rows: [r] } = await pool.query(
        'SELECT owner FROM check_runs WHERE run_id = $1 AND admitted_at IS NOT NULL', [resumeRunId]);
      if (r) adopt = { runId: resumeRunId, owner: r.owner };
    } catch { /* nothing to adopt: the suite runs again */ }
  }
  return runSuite(config, pool, app, parsed, sha, { adopt, onRunId, signal, reuse: reuse === true, phase });
}

module.exports = {
  mergePause,
  fixStepOf,
  fixOf,
  describe,
  classify,
  firstFailingTest,
  parseRepo,
  runMainSuite,
  noteFlakes,
  fileFlakeRequests,
  fileFlakeRequest,
  fileBotIssue,
  flakeRequestText,
  baselineNeedsRefresh,
  baselineGapsAt,
  baselineRequestText,
  fileBaselineRefreshRequest,
  checkBaselineRefresh,
  BASELINE_REFRESH_SHARE,
  BASELINE_REQUEST_DAYS,
  BASELINE_REQUEST_TITLE,
  MAX_FLAKES_PER_RED,
  FLAKE_MEMORY_DAYS,
};
