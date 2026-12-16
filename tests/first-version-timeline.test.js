'use strict';

// A first version's timeline (newcomer run five, 13 October 2026): one
// `first_version_stage` event each time a project's first version moves to a
// new stage, written by the pipeline as it moves (services/
// first-version-timeline.js): its plan written, Build it, its build taking
// its slot, the spec turn, the first look, the build turn, the build pushed,
// each review round, the proposal (its checks), the merge and live. Run
// five's timings could only be pieced together from screenshots and a
// polling watcher. Beside it, the live build loop's own last pass, which
// get_homeroom_bot carried as the shadow lane's.
//
// The rows themselves, against the real schema: tests/first-version-timeline-postgres.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const timeline = require('../src/services/first-version-timeline');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

function recordingPool() {
  const queries = [];
  return {
    queries,
    async query(sql, params) { queries.push({ sql, params }); return { rows: /INSERT INTO events/.test(sql) ? [{ id: queries.length }] : [] }; },
  };
}

test('the stages, and the build steps that are stages', () => {
  assert.deepEqual(timeline.STAGES, [
    'plan_written', 'go_ahead', 'picked_up', 'spec_started', 'first_look_saved', 'build_started',
    'build_done', 'review_round', 'testing_started', 'merged', 'live',
  ]);
  assert.deepEqual(timeline.STAGE_OF_STEP, {
    spec_turn: 'spec_started', build_turn: 'build_started', landed: 'build_done', proposed: 'testing_started',
  });
  // Every step it names is a boundary the build reaches and tells its
  // caller of (homeroom-bot-live.js buildAndPropose's step).
  const live = read('src/services/homeroom-bot-live.js');
  for (const step of Object.keys(timeline.STAGE_OF_STEP)) assert.ok(live.includes(`await step('${step}'`), step);
  assert.equal(require('../src/services/events').EVENT_TYPES.FIRST_VERSION_STAGE, 'first_version_stage');
});

test('a stage is written for its run, or its project before there is one; its detail is numbers and codes only', async () => {
  const pool = recordingPool();
  assert.equal(await timeline.record(pool, {
    runId: 41, stage: 'review_round', sessionId: 9,
    detail: { round: 2, rounds: 3, words: 'A sentence somebody wrote', nested: { a: 1 }, stage: 'live', runId: 7, bad_key: 1, nan: NaN },
  }), true);
  const [byRun] = pool.queries;
  assert.equal(byRun.sql, timeline.BY_RUN_SQL);
  assert.deepEqual(byRun.params.slice(0, 3), [41, 9, 'first_version_stage']);
  assert.deepEqual(JSON.parse(byRun.params[3]), { round: 2, rounds: 3, stage: 'review_round' });
  // Only a first version's live run, joined to its first-version row.
  assert.match(timeline.BY_RUN_SQL, /JOIN homeroom_bot_first_versions f\s+ON f\.app_id = r\.app_id AND f\.issue_number = r\.issue_number AND f\.bot_builds/);
  assert.match(timeline.BY_RUN_SQL, /WHERE r\.id = \$1::int AND r\.mode = 'live'/);
  assert.match(timeline.BY_RUN_SQL, /SELECT f\.user_id, f\.app_id/, 'its maker and its project');

  assert.equal(await timeline.record(pool, { appId: 3, stage: 'plan_written', detail: { source: 'make_it', questions: 2 } }), true);
  assert.equal(pool.queries[1].sql, timeline.BY_APP_SQL);
  assert.deepEqual(pool.queries[1].params, [3, 'first_version_stage', JSON.stringify({ source: 'make_it', questions: 2, stage: 'plan_written' })]);

  // A code is a short lower-case word; anything else is left out.
  assert.deepEqual(timeline.cleanDetail({ how: 'saved_screen', why: 'Because it broke', ok: true, ms: 12.5 }), { how: 'saved_screen', ok: true, ms: 12.5 });
  assert.deepEqual(timeline.cleanDetail(null), {});
});

test('best effort: nothing written for no stage, no run, or a pool that fails, and it never throws', async () => {
  const pool = recordingPool();
  assert.equal(await timeline.record(pool, { runId: 1, stage: 'deployed' }), false);
  assert.equal(await timeline.record(pool, { stage: 'live' }), false);
  assert.equal(await timeline.record(pool, { runId: 'x', stage: 'live' }), false);
  assert.equal(await timeline.record(null, { runId: 1, stage: 'live' }), false);
  assert.deepEqual(pool.queries, []);
  assert.equal(await timeline.record({ async query() { throw new Error('connection refused'); } }, { runId: 1, stage: 'live' }), false);
  assert.equal(await timeline.record({ query() { return undefined; } }, { runId: 1, stage: 'live' }), false);
  assert.equal(await timeline.recordStep(pool, { runId: 1, step: 'session' }), false, 'not every step is a stage');
  assert.equal(await timeline.recordStep(pool, { runId: 1, step: 'landed', detail: { partial: true } }), true);
  assert.deepEqual(JSON.parse(pool.queries[0].params[3]), { partial: true, stage: 'build_done' });
});

test('each review round is a stage as its review begins, for a live run only', async () => {
  const live = require('../src/services/homeroom-bot-live');
  const botReview = require('../src/services/bot-review');
  const realLoop = botReview.runReviewLoop;
  const realReview = botReview.reviewCapture;
  try {
    botReview.reviewCapture = async () => ({ ok: true, verdict: 'ship', issues: [] });
    botReview.runReviewLoop = async ({ review }) => {
      await review({ round: 1, capture: {}, previousIssues: null, timeoutMs: 1000 });
      await review({ round: 2, capture: {}, previousIssues: null, timeoutMs: 1000 });
      return { rounds: [] };
    };
    const args = (owner) => ({
      pool: recordingPool(), config: {}, bot: { id: 1 }, app: { id: 3, slug: 'club-votes' }, repo: { owner: 'o', repo: 'r' },
      session: { id: 9 }, branchName: 'b', seed: '', spec: '', deps: { worker: {} }, runBuildTurn: async () => ({}),
      turnBudgetMs: 1000, readsImages: false, platformRepo: false, skipNow: async () => null, onProgress: null,
      start: { sha: 'abc', commits: 1 }, review: { reviewer: { model: 'm', maxRounds: 3, budgetMinutes: 10 }, owner },
    });
    const run = args({ botRunId: 41 });
    await live.reviewLanded(run);
    const rows = run.pool.queries.filter((q) => /INSERT INTO events/.test(q.sql));
    assert.deepEqual(rows.map((q) => [q.params[0], q.params[1], JSON.parse(q.params[3])]), [
      [41, 9, { round: 1, rounds: 3, stage: 'review_round' }],
      [41, 9, { round: 2, rounds: 3, stage: 'review_round' }],
    ]);
    const trial = args({ trialId: 5 });
    await live.reviewLanded(trial);
    assert.deepEqual(trial.pool.queries, [], 'a bench trial has no timeline');
  } finally {
    botReview.runReviewLoop = realLoop;
    botReview.reviewCapture = realReview;
  }
});

test('the pipeline writes each stage where it happens', () => {
  const bot = read('src/services/homeroom-bot.js');
  // Build it: when, kept (go_ahead_at), and as a stage.
  assert.match(bot, /SET awaiting_go_at = NULL, live_build_waiting_at = NOW\(\), go_ahead_at = NOW\(\),/);
  assert.match(bot, /void timeline\.record\(pool, \{ runId, stage: 'go_ahead', detail: \{ answers: chosen\.length \} \}\);/);
  // The plan, written by the triage (a plan from Make it was recorded when it was written).
  assert.match(bot, /if \(!parsed\?\.fromMakeIt\) \{\s+void timeline\.record\(pool, \{ runId, stage: 'plan_written', detail: \{ source: 'triage'/);
  assert.match(bot, /fromMakeIt: true,\s+\};\s+const caps = await simulateCaps/);
  // Its build takes its slot: how long it waited, logged and a stage.
  assert.match(bot, /const claim = await claimLiveBuild\(pool, \{ runId, sessionId: session\.id \}\);\s+if \(!claim\.claimed\) return LOST_CLAIM;/);
  assert.match(bot, /log\.info\('homeroom-bot', 'A live build took its slot', \{\s+app: app\.slug, issueNumber, runId, sessionId: session\.id, waitedMs, attempt: claims,/);
  assert.match(bot, /stage: 'picked_up', sessionId: session\.id,/);
  // The build's own steps, for a first version only, and nothing else: the
  // build keeps its own steps (durable-steps.js).
  assert.match(bot, /onStep: \(name, data\) => \{[\s\S]{0,200}if \(firstVersion\) \{\s+void timeline\.recordStep\(pool, \{\s+runId, step: name, sessionId: data\.sessionId,[\s\S]{0,300}?\}\);\s+\}\s+\},\n\s+origin: \{ lane: 'live', runId \},/);
  // Its first look, whichever way it was drawn.
  assert.match(bot, /stage: 'first_look_saved', detail: \{ from: 'saved_screen' \}/);
  assert.match(bot, /if \(drawn\) void timeline\.record\(pool, \{ runId, stage: 'first_look_saved', detail: \{ from: 'spec' \} \}\);\s+return drawn;/);
  // Merged, and live: noteProposalMerged is asked once production runs the
  // change (the bot's change machine), so both are recorded then, each once
  // and awaited (its work runs again when a later part fails: trace-bot-notes bug 12).
  const dm = read('src/services/homeroom-bot-dm.js');
  assert.match(dm, /SELECT r\.id AS run_id, r\.app_id, r\.issue_number/);
  assert.match(dm, /await timeline\.record\(pool, \{ runId: run\.run_id, stage: 'merged', sessionId: session\.id, once: true, strict: !!deps\.strict \}\);/);
  assert.match(dm, /await timeline\.record\(pool, \{ runId: run\.run_id, stage: 'live', sessionId: session\.id, once: true, strict: !!deps\.strict \}\);/);
  // And at Make it, before there is a run.
  assert.match(read('src/services/first-version-plan.js'), /appId: app\.id, stage: 'plan_written', detail: \{ source: 'make_it', questions: made\.plan\.questions\.length \},/);
});

test('tables journey replays two clocks without borrowing a retry, preview or follow-up', () => {
  const { project } = require('../src/framework2-creation/journey-report');
  const id = '10596161-5005-4000-a000-b7db31d56e31';
  const at = time => new Date('2026-12-12T15:' + time + 'Z');
  const request = { metadata: { key: 'request', journeyId: id, clientAt: at('34:46') }, created_at: at('34:48.148') };
  const fact = (kind, session_id, time) => ({ session_id, created_at: at(time), metadata: { kind, runId: 4, turnId: id } });
  const moment = (kind, time) => ({ user_id: 3, created_at: at('35:13'), metadata: { kind, clientAt: at(time) } });
  const shown = moment('questions_shown', '34:51');
  const input = {
    app: { id: 1, created_by: 3, issue_number: 1 },
    runs: [4, 5].map(n => ({ id: n, mode: 'live', issue_number: 1, build_session_id: n,
      go_ahead_at: n === 4 ? at('35:12.499') : at('40:00') })),
    stages: [{ metadata: { stage: 'go_ahead', runId: 4 }, created_at: at('35:13') }],
    facts: [fact('build_dispatched', 4, '37:00'), fact('starter_ready', 3, '36:54'), request, fact('allocated', 3, '36:52.512'),
      fact('starter_ready', 3, '36:53'), fact('first_source_edit', 4, '37:03')],
    moments: [moment('submit_tapped', '35:12'), shown, shown],
    sessions: [{ id: 5, merged_at: at('46:49'), live_at: at('47:01'), merged_head_sha: 'b'.repeat(40) }],
    checks: [{ id, head: 'a'.repeat(40), session_id: 4, created_at: at('42:31'), verdict: 'passing' }],
    turns: ['homeroom_bot_build', 'homeroom_bot_followup'].map(component => ({
      id, component, session_id: 4, metrics: { first_file_change_ms: 100, raw: 'private' },
    })),
  };
  input.turns.push({ ...input.turns[0], id: '10596161-5005-4000-a000-b7db31d56e32' }); // review fix
  const report = project(input);
  assert.deepEqual(project({ ...input, facts: [...input.facts].reverse() }), report);
  assert.equal(report.creatorWaitMs, 21000);
  const starters = report.events.filter(e => e.kind === 'starter_ready');
  assert.equal(starters.length, 1);
  assert.equal(starters[0].sessionId, 3);
  assert.equal(starters[0].fromConfirmationMs, 100501);
  assert.equal(starters[0].fromRequestMs, 124852);
  assert.equal(starters[0].revision, null);
  assert.equal(report.events.at(-1).fromConfirmationMs, 708501);
  assert.equal(report.events.at(-1).revision, 'b'.repeat(40));
  assert.equal(report.events.filter(e => e.kind === 'confirmed').length, 1);
  assert.equal(report.clocks.length, 1);
  assert.equal(report.clocks[0].firstBrowserCallMs, null);
  assert.ok(!JSON.stringify(report).includes('private'));
  assert.equal(project({ ...input, stages: [] }).confirmedAt, null);
  assert.equal(project({ ...input, facts: [] }), null);
  assert.equal(project({ ...input, moments: [shown, moment('submit_tapped', '34:49')] }).creatorWaitMs, null);
});

test('only successful file changes signal source and feature edits, never a delete or failed edit', () => {
  const worker = require('../src/services/worker');
  const state = worker.newWatchState();
  const seen = [];
  state.agentBackend = 'codex_openrouter';
  state.observeCreation = k => seen.push(k);
  const parse = value => worker.parseLine(typeof value === 'string' ? value : JSON.stringify(value), () => {}, state);
  const edit = (status, kind, path) => parse({ type: 'item.completed', item: { type: 'file_change', status, changes: [{ kind, path }] } });
  edit('failed', 'add', 'src/routes/loans.tsx');
  edit('completed', 'delete', 'src/routes/example.tsx');
  edit('completed', 'add', 'src/routeTree.gen.ts');
  assert.deepEqual(seen, []);
  parse('__USERNODE_PHASE__ react-preview-ready');
  parse('__USERNODE_PHASE__ starter-data-ready');
  edit('completed', 'update', 'src/main.tsx');
  assert.deepEqual(seen, ['preview_serving', 'starter_ready', 'first_source_edit']);
  state.agentHarness = 'claude';
  for (const is_error of [true, false]) {
    parse({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Write', id: 'x',
      input: { file_path: '/home/node/workspace/src/routes/loans.tsx' } }] } });
    parse({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'x', is_error }] } });
  }
  assert.deepEqual(seen.slice(3), ['first_source_edit', 'first_feature_edit']);
});

test('server verification is independent of browser discovery and bound to the release', () => {
  const { project } = require('../src/framework2-creation/journey-report');
  const id = '10596161-5005-4000-a000-b7db31d56e31';
  const sha = 'f'.repeat(40);
  const at = ms => new Date(1700000000000 + ms);
  const fact = (kind, ms, release = 4) => ({ session_id: 3, created_at: at(ms),
    metadata: { runId: 2, kind, release, sha, checkId: id, secret: 'private' } });
  const run = (...facts) => project({
    app: { id: 1, issue_number: 1 }, runs: [{ id: 2, issue_number: 1, mode: 'live', build_session_id: 3 }],
    stages: [{ created_at: at(0), metadata: { stage: 'go_ahead', runId: 2 } }],
    turns: [], sessions: [], moments: [],
    checks: [{ id, head: sha, session_id: 3, created_at: at(1000), settled_at: at(16000) }],
    facts: [{ created_at: at(0), metadata: { journeyId: id, key: 'request' } }, fact('draft_published', 1000), ...facts],
  });
  const ready = fact('draft_servable', 1200);
  const observed = fact('preview_ready', 14000);
  const visible = fact('hub_visible', 14100);
  const creator = run(ready, fact('creator_ready', 900), fact('creator_servable', 1100), fact('creator_visible', 1800));
  assert.equal(creator.events.find(e => e.kind === 'creator_visible').readyToVisibleMs, 700);
  assert.equal(creator.draftWindows[0].readyToVisibleMs, null);
  assert.equal(run(ready, fact('creator_visible', 1800)).events.find(e => e.kind === 'creator_visible').readyToVisibleMs, null);
  const absent = run(ready).draftWindows[0];
  assert.equal(absent.confirmationToServableMs, 1200);
  assert.equal(absent.publicationToVerificationMs, 200);
  assert.equal(absent.expiredBeforeVisibility, true);
  assert.equal(absent.readyToVisibleMs, null);
  const late = run(ready, observed, visible);
  assert.equal(late.draftWindows[0].readyToVisibleMs, 12900);
  assert.equal(late.draftWindows[0].readyObservedAt, at(14000).toISOString());
  assert.doesNotMatch(JSON.stringify(late), /private/);
  assert.equal(run(observed, visible).draftWindows[0].readyToVisibleMs, null);
  assert.equal(run(fact('draft_servable', 1200, 5), visible).draftWindows[0].readyToVisibleMs, null);
  const early = run(visible, fact('draft_servable', 14500)).draftWindows[0];
  assert.equal(early.clockInversion, true);
  assert.equal(early.readyToVisibleMs, null);
  assert.equal(run(fact('draft_missed', 9000)).draftWindows[0].expiredBeforeVerification, true);
});
