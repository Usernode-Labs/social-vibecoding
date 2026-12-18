'use strict';

// 5 Nov 2026 (docs/plans/bot-one-model.md, step 3): one work state per
// request and change. These pin the decider, where an item goes for each
// viewer, and the moments a change of stage rings.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ws = require('../src/services/work-state');
const ROOT = path.join(__dirname, '..');

const NOW = new Date('2026-11-05T12:00:00Z');
const ago = (min) => new Date(NOW.getTime() - min * 60 * 1000).toISOString();
const base = { app_id: 1, issue_number: 7, mode: 'live', run_at: ago(30), request_closed: false };
const derive = (extra) => ws.derive({ ...base, ...extra }, { now: NOW });

// #6563: an approved, tested change whose merge GitHub is holding is not
// going live yet. #6594: waiting on GitHub's required checks is still
// approved; only GitHub itself holding the merge reads "Waiting to merge".
test('an approved change waiting on GitHub says Approved, and a GitHub hold says Waiting to merge', () => {
  const held = { stage: 'going_live', line: { code: 'github_checks' } };
  assert.equal(ws.stageSays(held), 'Approved');
  assert.equal(ws.stageSays({ stage: 'going_live', line: { code: 'github_wait' } }), 'Waiting to merge');
  assert.equal(ws.lineSays(held), "Waiting on GitHub's checks");
  assert.equal(ws.lineSays({ stage: 'going_live', line: { code: 'github_wait' } }), 'Waiting on GitHub');
  assert.equal(ws.stageSays({ stage: 'going_live' }), 'Going live', 'a plain merge keeps its word');
  // 11 Nov 2026: the mapping exists once, on the server, and ships with the
  // row as phrase ids of the core catalog (`words`), so the browser says
  // the same words without a table of its own.
  assert.deepEqual(ws.phrasesOf(held), {
    stage: { id: 'core:work.stage.approved' },
    stageOthers: { id: 'core:work.stage.approved' },
    line: { id: 'core:work.line.githubChecks' },
  });
  const githubWait = { stage: 'going_live', line: { code: 'github_wait' } };
  assert.deepEqual(ws.phrasesOf(githubWait).stage, { id: 'core:work.stage.waitingToMerge' });
  const core = JSON.parse(fs.readFileSync(path.join(ROOT, 'frontend/locales/en/core.json'), 'utf8'));
  assert.equal(core['work.stage.waitingToMerge'].text, ws.stageSays(githubWait), 'the server reads the catalog\'s words');
  assert.equal(core['work.stage.approved'].text, ws.stageSays(held));
});

// 11 Nov 2026: the words of every stage, why, reason and line are phrase
// ids that exist in the core catalog, with their values; the English the
// server says is that catalog's.
test('every phrase an item can carry is in the core catalog', () => {
  const core = JSON.parse(fs.readFileSync(path.join(ROOT, 'frontend/locales/en/core.json'), 'utf8'));
  const has = (phrase) => {
    const key = phrase.id.replace(/^core:/, '');
    return !!core[key] || (!!core[`${key}_one`] && !!core[`${key}_other`]);
  };
  const items = [
    ...ws.STAGES.map((stage) => ({ stage })),
    ...ws.WHYS.map((why) => ({ stage: 'waiting_for_you', why })),
    ...ws.REASONS.map((reason) => ({ stage: 'stopped', reason })),
    // Every line code, on each stage it is written on (the one table:
    // src/services/work-stages.json), with the values a stored line carries.
    ...require('../src/services/work-stages').LINE_CODES.flatMap((code) => require('../src/services/work-stages').LINE[code].stages
      .map((stage) => ({ stage, line: { code, place: 2, round: 1, of: 2, failing: 3, minutes: 4, count: 2, by: 'ada', text: 'Why.' } }))),
    { stage: 'checking', line: { code: 'approved_checking' } },
    { stage: 'up_for_vote', line: { code: 'earlier_yes', count: 2 } },
    { stage: 'reading', line: { code: 'queued', place: 3 } },
    { stage: 'building', line: { code: 'reviewing', round: 1, of: 2 } },
    { stage: 'checking', line: { code: 'checks_failing', failing: 2 } },
    { stage: 'checking', line: { code: 'checks_running', minutes: 4 } },
    { stage: 'building', line: { code: 'claimed', by: 'ada' } },
    { stage: 'waiting_for_you', why: 'decide', line: { code: 'reason', text: 'It needs a person.' } },
  ];
  for (const item of items) {
    const words = ws.phrasesOf(item);
    for (const phrase of [words.stage, words.stageOthers, words.line].filter(Boolean)) {
      assert.ok(has(phrase), `${phrase.id} is in the catalog`);
    }
    assert.ok(ws.says(item), `${JSON.stringify(item)} says something`);
  }
  assert.equal(ws.lineSays({ stage: 'reading', line: { code: 'queued', place: 3 } }), 'Number 3 in line');
  assert.equal(ws.lineSays({ stage: 'checking', line: { code: 'checks_failing', failing: 1 } }), '1 test failing');
  assert.equal(ws.lineSays({ stage: 'checking', line: { code: 'checks_failing', failing: 2 } }), '2 tests failing');
  assert.deepEqual(ws.phrasesOf({ stage: 'checking', line: { code: 'checks_failing', failing: 2 } }).line,
    { id: 'core:work.line.checksFailingCount', values: { count: 2 } });
  assert.equal(ws.stageSays({ stage: 'waiting_for_you', why: 'plan' }, { yours: false }), core['work.whyOthers.plan'].text);
  // 11 Nov 2026 (one model): the browser words nothing itself; it draws the
  // words the server sends with the standing.
  const ts = fs.readFileSync(path.join(ROOT, 'frontend/src/lib/work-state.ts'), 'utf8');
  assert.match(ts, /const said = words \? \(yours \? words\.stage : words\.stageOthers\) : null;/);
  assert.doesNotMatch(ts, /github_checks|waitingToMerge/);
});

// #6594: once a change has the votes its rule needs, nothing says "Up for a
// vote" while its checks run. #6695: it is still being tested, so it says
// Checking; Approved is kept for GitHub's own required checks.
test('#6695: a change whose votes are in says Checking while its tests run', () => {
  const request = (extra) => derive({ proposal_status: 'promoted', ...extra });
  const running = request({ votes_in: true, check_state: 'pending' });
  assert.equal(running.stage, 'checking');
  assert.deepEqual(running.line, { code: 'approved_checking' });
  assert.equal(ws.stageSays(running), 'Checking');
  assert.equal(ws.lineSays(running), 'Checking the latest version');
  assert.equal(ws.says(running), 'Checking · Checking the latest version', 'as the request words it');

  const failing = request({ votes_in: true, check_state: 'failing' });
  assert.equal(failing.stage, 'checking');
  assert.deepEqual(failing.line, { code: 'checks_failing' }, 'a failure keeps today’s failing words');

  const passing = request({ votes_in: true, check_state: 'passing' });
  assert.equal(passing.stage, 'going_live', 'its votes are in and it is being merged');

  const github = request({ votes_in: true, check_state: 'passing', integration_block_reasons: ['github_checks'] });
  assert.equal(ws.stageSays(github), 'Approved');
  assert.equal(ws.lineSays(github), "Waiting on GitHub's checks");

  // A change with no request of its own reads the same.
  const change = (extra) => ws.deriveChange({ status: 'promoted', check_state: 'pending', ...extra }, { now: NOW });
  assert.deepEqual(change({ votes_in: true }).line, { code: 'approved_checking' });
  assert.equal(ws.deriveChange({ status: 'promoted', check_state: 'passing', votes_in: true }, { now: NOW }).stage, 'going_live');
  assert.equal(ws.deriveChange({ status: 'promoted', check_state: 'failing', votes_in: true }, { now: NOW }).line.code,
    'checks_failing', 'a failure stays a failure');

  // Without its votes it still asks for one, and says why a push retired them.
  const retired = change({ check_state: 'passing', earlier_yes: 4 });
  assert.equal(retired.stage, 'up_for_vote');
  assert.deepEqual(retired.line, { code: 'earlier_yes', count: 4 });
  assert.equal(ws.lineSays(retired), 'Changed since its 4 yes votes, which count again once each is confirmed');
  assert.equal(ws.lineSays({ stage: 'up_for_vote', line: { code: 'earlier_yes', count: 1 } }),
    'Changed since its yes vote, which counts again once confirmed');
  const core = JSON.parse(fs.readFileSync(path.join(ROOT, 'frontend/locales/en/core.json'), 'utf8'));
  for (const key of ['work.stage.checking', 'work.line.approvedChecking', 'work.line.earlierYes_one', 'work.line.earlierYes_other']) {
    assert.ok(core[key] && core[key].text, `${key} is in the catalog`);
  }
  // The words ship with the row as phrase ids (`words`); the English is the catalog's.
  assert.deepEqual(ws.phrasesOf(running), {
    stage: { id: 'core:work.stage.checking' },
    stageOthers: { id: 'core:work.stage.checking' },
    line: { id: 'core:work.line.approvedChecking' },
  });
  assert.deepEqual(ws.phrasesOf(retired).line, { id: 'core:work.line.earlierYes', values: { count: 4 } });
  assert.equal(core['work.stage.checking'].text, ws.stageSays(running));
  assert.equal(core['work.line.approvedChecking'].text, ws.lineSays(running));
  // 11 Nov 2026 (one model): a change whose votes are in is not open for
  // votes, so Needs you and the vote digest never ask for one.
  assert.equal(ws.voteOpenOf(change({ votes_in: true })), false);
  assert.equal(ws.voteOpenOf(ws.deriveChange({ status: 'promoted', check_state: 'passing', votes_in: true }, { now: NOW })), false);
  assert.equal(ws.voteOpenOf(retired), true, 'retired yes votes still ask for a vote');
  assert.match(ws.APPROVED_SQL('w'), /w\.stage = 'going_live' OR w\.line->>'code' IN \('approved_checking', 'github_checks'\)/);
});

test('the ten stages, and nothing else, are what a request can be in', () => {
  assert.deepEqual(ws.STAGES, ['reading', 'planning', 'waiting_for_you', 'building', 'checking',
    'up_for_vote', 'going_live', 'live', 'stopped', 'closed']);
  assert.deepEqual(ws.WHYS, ['question', 'plan', 'decide', 'already_works', 'needs_detail']);
});

// #6399: #6351's hand-back reason named a limit Homeroom lifted on 6 Nov
// 2026 (it could not read a plan a person posted), so its card offers to
// read it again rather than keeping a reason that is no longer true.
test('#6399: a hand-back reason a release has since lifted is out of date', () => {
  const line = {
    code: 'reason',
    text: "A design decision: the new look exists only in evan's version 3 plan, which cannot be read here, and the request does not say whether the p…",
  };
  const before = { stage: 'waiting_for_you', why: 'decide', line, since: '2026-11-05T11:19:00Z' };
  assert.equal(ws.outdatedReason(before), 'posted_plan');
  assert.equal(ws.outdatedReason({ ...before, since: '2026-11-06T14:00:00Z' }), null,
    'a reason given after the fix is current');
  assert.equal(ws.outdatedReason({ ...before, line: { code: 'reason', text: 'It cannot read what the plan says.' } }),
    'posted_plan', 'the other word order');
  assert.equal(ws.outdatedReason({ ...before, line: { code: 'reason', text: 'Not a small change.' } }), null,
    'an unrelated decide reason');
  assert.equal(ws.outdatedReason({ ...before, stage: 'building' }), null);
  assert.equal(ws.outdatedReason({ ...before, line: { code: 'queued', place: 2 } }), null, 'not a reason line');
  assert.equal(ws.outdatedReason(null), null);
});

test('the bot\'s own step maps to one stage, with its queue or hold on the second line', () => {
  const reading = derive({ queue_id: 3, started_at: ago(1), verdict: null });
  assert.equal(reading.stage, 'reading');
  assert.equal(reading.whoseMove, 'bot');
  const queued = derive({ queue_id: 3, enqueued_at: ago(5), queue_place: 4, verdict: null, run_at: null, mode: null });
  assert.deepEqual([queued.stage, queued.line], ['reading', { code: 'queued', place: 4 }]);
  const held = derive({ verdict: 'ready', build_ok: null, cap_suppressed: 'builds_per_app' });
  assert.deepEqual([held.stage, held.line.code], ['building', 'held_builds']);
  const building = derive({ verdict: 'ready', build_ok: null, build_session_id: 9, build_status: 'active', spec_at: ago(10) });
  assert.equal(building.stage, 'building');
  const planning = derive({ verdict: 'ready', build_ok: null, build_session_id: 9, build_status: 'active' });
  assert.equal(planning.stage, 'planning');
});

test('the requester\'s move is always waiting_for_you, with why', () => {
  const plan = derive({ verdict: 'ready', build_ok: null, plan_waiting_at: ago(20) });
  assert.deepEqual([plan.stage, plan.why, plan.whoseMove], ['waiting_for_you', 'plan', 'requester']);
  const question = derive({ question_at: ago(3), verdict: 'question' });
  assert.deepEqual([question.stage, question.why], ['waiting_for_you', 'question']);
  const askedInThread = derive({ verdict: 'question' });
  assert.deepEqual([askedInThread.stage, askedInThread.why], ['waiting_for_you', 'question'], 'a question asked in the request\'s thread');
  const decide = derive({ verdict: 'person', run_reason: 'Not a small change.\nIt touches every page.' });
  assert.deepEqual([decide.stage, decide.why, decide.line], ['waiting_for_you', 'decide', { code: 'reason', text: 'Not a small change.' }]);
  const works = derive({ verdict: 'person', run_already_done: true });
  assert.equal(works.why, 'already_works');
  const empty = derive({ verdict: 'empty' });
  assert.equal(empty.why, 'needs_detail');
  const blocked = derive({ verdict: 'ready', build_ok: false, build_error: 'blocked: no screen to draw' });
  assert.equal(blocked.why, 'needs_detail');
});

test('a change\'s stages: checking, up for a vote, going live, live; a first version goes live without a vote', () => {
  const change = { proposal_session_id: 50, proposal_at: ago(60), checks_sha: 'a', reviewed_head_sha: 'a', verdict: 'ready', build_ok: true };
  assert.equal(derive({ ...change, proposal_status: 'promoted', check_state: 'pending' }).stage, 'checking');
  const failing = derive({ ...change, proposal_status: 'promoted', check_state: 'failing', failed_checks: 2 });
  assert.deepEqual([failing.stage, failing.line], ['checking', { code: 'checks_failing', failing: 2 }]);
  const vote = derive({ ...change, proposal_status: 'promoted', check_state: 'passing' });
  assert.deepEqual([vote.stage, vote.whoseMove], ['up_for_vote', 'group']);
  const first = derive({ ...change, proposal_status: 'promoted', check_state: 'passing', first_version: true });
  assert.deepEqual([first.stage, first.line], ['going_live', { code: 'first_version' }]);
  assert.equal(derive({ ...change, proposal_status: 'merging' }).stage, 'going_live');
  assert.equal(derive({ ...change, proposal_status: 'merged', merged_at: ago(5) }).stage, 'live');
});

test('stopped says why; a closed request is closed; a claim is being built by its claimer', () => {
  const stopped = derive({ verdict: 'ready', build_ok: false, build_error: 'the build turn failed' });
  assert.deepEqual([stopped.stage, stopped.reason], ['stopped', 'build_failed']);
  assert.equal(derive({ verdict: 'failed' }).reason, 'look_failed');
  assert.equal(derive({ verdict: 'person', request_closed: true }).stage, 'closed');
  const claimed = derive({ verdict: null, mode: null, claimed_by: 'ada', claimed_at: ago(2) });
  assert.deepEqual([claimed.stage, claimed.whoseMove, claimed.line], ['building', 'builder', { code: 'claimed', by: 'ada' }]);
  const nothing = derive({ verdict: null, mode: null, run_at: null });
  assert.deepEqual([nothing.stage, nothing.line], ['reading', { code: 'waiting' }]);
});

test('a private thread holding it for the requester\'s plan wins over waiting in line', () => {
  const held = derive({ queue_id: 3, enqueued_at: ago(5), verdict: null, mode: null, awaiting_plan: true });
  assert.deepEqual([held.stage, held.line, held.whoseMove], ['planning', { code: 'planning_with_you' }, 'requester']);
});

// 18 Dec 2026: a suggestion a visitor sent from the app's own page waits for
// a member to say Homeroom bot may build it (services/visitor-suggestions.js).
// Its hold is a posted hold with no person, so the lane's own question
// (awaiting_plan) is true of it too; it is nobody's plan, and its place in
// the queue means nothing until then.
test('a visitor\'s suggestion waiting for a member reads as not started, never as a plan or a place in line', () => {
  const waiting = derive({ queue_id: 3, enqueued_at: ago(5), verdict: null, mode: null, awaiting_plan: true, visitor_hold: true });
  assert.deepEqual([waiting.stage, waiting.line], ['reading', { code: 'waiting' }]);
  assert.deepEqual(derive({ verdict: null, mode: null, run_at: null, awaiting_plan: true, visitor_hold: true }).line, { code: 'waiting' });
  // Started by a member (the hold is lifted): the queue's own words again.
  const started = derive({ queue_id: 3, enqueued_at: ago(5), verdict: null, mode: null });
  assert.notDeepEqual(started.line, { code: 'waiting' });
});

// 13 Nov 2026: a tester's request read "Ready to build · Number 1 in line"
// beside Let the bot build it now. Its build had reached the line, and their
// own private thread held it: the lane starts no such build, so it waited
// for them, and the queue's words were false.
test('a private thread holds a request that had reached the build line too: it waits for its requester, not for a slot', () => {
  const ready = { verdict: 'ready', build_ok: null, build_waiting_at: ago(4), build_place: 1 };
  const queued = derive(ready);
  assert.deepEqual([queued.stage, queued.line, queued.whoseMove], ['building', { code: 'queued', place: 1 }, 'bot']);
  assert.equal(ws.says(queued), 'Ready to build · Number 1 in line', 'with no hold, the line');
  const held = derive({ ...ready, awaiting_plan: true });
  assert.deepEqual([held.stage, held.line, held.whoseMove], ['planning', { code: 'planning_with_you', ready: true }, 'requester']);
  assert.equal(ws.says(held), 'Planning · Planning it with you in a private thread', 'the reading stage\'s own words');
  assert.deepEqual(ws.phrasesOf(held), ws.phrasesOf(derive({ queue_id: 3, enqueued_at: ago(5), verdict: null, mode: null, awaiting_plan: true })),
    'every screen draws it as it draws a held request still waiting to be read');
  // One of the project's limits holding the build is the same: its turn is
  // not taken back up while the thread holds it.
  for (const cap of ['builds_per_app', 'proposals_per_app']) {
    const capped = { verdict: 'ready', build_ok: null, cap_suppressed: cap };
    assert.equal(derive(capped).stage, 'building', cap);
    assert.deepEqual(derive({ ...capped, awaiting_plan: true }).line, { code: 'planning_with_you', ready: true }, cap);
  }
  // It is nobody's wait and no work under way: not busy, in Waiting, and the
  // bot is not "on it" for the page, though its build is still in the bot's
  // queue, so asking the bot to build it again is refused.
  assert.equal(ws.busyNow(held), false);
  assert.equal(ws.placeFor(held, { requester: true }), 'waiting');
  assert.deepEqual(ws.botWorkOf(held), { what: 'queued', since: held.since });
  assert.equal(ws.botWorkOf(derive({ queue_id: 3, enqueued_at: ago(5), verdict: null, mode: null, awaiting_plan: true })), null);
  // A build that started is the bot's: the hold is over by then. A person's
  // claim on a ready request is still theirs.
  const started = derive({ ...ready, build_waiting_at: null, build_session_id: 9, build_started_at: ago(2), awaiting_plan: true });
  assert.deepEqual([started.line, started.whoseMove], [null, 'bot'], 'the bot writing its own plan for a build under way');
  const claimed = derive({ ...ready, awaiting_plan: true, claimed_by: 'ada', claimed_at: ago(40) });
  assert.deepEqual(claimed.line, { code: 'claimed', by: 'ada' });
  // A change up for a vote is never held.
  assert.equal(derive({ proposal_session_id: 50, proposal_at: ago(60), checks_sha: 'a', reviewed_head_sha: 'a', verdict: 'ready', build_ok: true,
    proposal_status: 'promoted', check_state: 'passing', awaiting_plan: true }).stage, 'up_for_vote');
});

test('a change with no request of its own', () => {
  assert.equal(ws.deriveChange({ status: 'active', last_activity_at: ago(1) }).stage, 'building');
  assert.equal(ws.deriveChange({ status: 'promoted', check_state: 'pending' }).stage, 'checking');
  assert.equal(ws.deriveChange({ status: 'promoted', check_state: 'passing' }).stage, 'up_for_vote');
  assert.equal(ws.deriveChange({ status: 'merged', merged_at: ago(3) }).stage, 'going_live');
  assert.equal(ws.deriveChange({ status: 'merged', live_at: ago(3) }).stage, 'live');
  assert.equal(ws.deriveChange({ status: 'closed' }).stage, 'closed');
});

test('where an item goes depends on whose move it is and who is looking', () => {
  const needs = { stage: 'waiting_for_you', why: 'decide' };
  assert.equal(ws.placeFor(needs, { requester: true }), 'needs');
  assert.equal(ws.placeFor(needs, { own: true }), 'waiting');
  assert.equal(ws.placeFor(needs, {}), null);
  assert.equal(ws.placeFor({ stage: 'building' }, { own: true }), 'next');
  assert.equal(ws.placeFor({ stage: 'reading', line: { code: 'queued' } }, { own: true }), 'waiting');
  assert.equal(ws.placeFor({ stage: 'up_for_vote' }, { own: true, voteOwed: true }), null, 'the feed lists the vote');
  assert.equal(ws.placeFor({ stage: 'up_for_vote' }, { own: true }), 'waiting');
  assert.equal(ws.placeFor({ stage: 'live', since: new Date().toISOString() }, { own: true }), 'live');
  assert.equal(ws.placeFor({ stage: 'live', since: ago(60 * 24 * 8) }, { own: true }), null, 'a week on, it is history');
  assert.equal(ws.placeFor({ stage: 'closed' }, { requester: true }), null);
});

// 6 Nov 2026 (#6402): a change still being checked says what it waits on, and
// is not asked for a vote until its checks pass and it merges cleanly.
test('a checking change words its wait: about N min left, or waiting to sync with main', () => {
  const estimate = { buildMs: 180000, checksMs: 540000 };
  // Ten minutes into a twelve-minute median run: about two minutes left.
  const running = ws.deriveChange({
    status: 'promoted', check_state: 'pending', check_phase: 'testing',
    checks_at: ago(10), checks_estimate: estimate,
  }, { now: NOW });
  assert.deepEqual([running.stage, running.line], ['checking', { code: 'checks_running', minutes: 2 }]);
  assert.equal(ws.lineSays(running), 'About 2 min left');
  // The phase may be absent on an old row: pending alone is still a run.
  const legacy = ws.deriveChange({
    status: 'promoted', check_state: 'pending', checks_at: ago(11), checks_estimate: estimate,
  }, { now: NOW });
  assert.deepEqual(legacy.line, { code: 'checks_running', minutes: 1 });
  // No estimate, a run past it, or a queued run: the stage word alone.
  assert.equal(ws.deriveChange({ status: 'promoted', check_state: 'pending', checks_at: ago(1) }, { now: NOW }).line, null);
  assert.equal(ws.deriveChange({
    status: 'promoted', check_state: 'pending', checks_at: ago(30), checks_estimate: estimate,
  }, { now: NOW }).line, null);
  assert.equal(ws.deriveChange({
    status: 'promoted', check_state: 'pending', check_phase: 'queued', checks_at: ago(1), checks_estimate: estimate,
  }, { now: NOW }).line, null);
  // Checks deferred until it merges cleanly, or a recorded conflict the lane
  // is resolving: "Syncing with main" (#6531).
  const deferred = ws.deriveChange({
    status: 'promoted', check_state: 'pending', check_phase: 'deferred', checks_estimate: estimate,
  }, { now: NOW });
  assert.deepEqual([deferred.stage, deferred.line], ['checking', { code: 'syncing' }]);
  assert.equal(ws.stageSays(deferred), 'Syncing with main');
  assert.equal(ws.lineSays(deferred), null, 'the stage word carries it; no second line');
  for (const extra of [{ merge_conflict_state: 'conflict' }, { integration_merges_clean: false }]) {
    assert.deepEqual(ws.deriveChange({ status: 'promoted', check_state: 'pending', ...extra }, { now: NOW }).line,
      { code: 'syncing' });
  }
  assert.deepEqual(ws.deriveChange({ status: 'promoted', check_state: 'pending', integration_merges_clean: false,
    integration_block_reasons: ['integrating'] }, { now: NOW }).line, { code: 'syncing' });
  // #6531: a conflict only a yes can move is up for a vote, with its line.
  const onYes = ws.deriveChange({
    status: 'promoted', check_state: 'passing', integration_merges_clean: false,
    integration_block_reasons: ['awaiting_approval'],
  }, { now: NOW });
  assert.deepEqual([onYes.stage, onYes.line], ['up_for_vote', { code: 'conflict_on_yes' }]);
  assert.equal(ws.lineSays(onYes), 'Conflicts with main: Homeroom resolves it once you approve');
  assert.equal(ws.voteOpenOf(onYes), true);
  // ...but only once it could take one: its checks
  // passed on the head up for a vote, it is not a first version, and its
  // shots are not still being taken. Until then it is checking, never open
  // for votes.
  const yesOnly = { status: 'promoted', integration_merges_clean: false, integration_block_reasons: ['awaiting_approval'] };
  const notYet = (row) => {
    const out = ws.deriveChange({ ...yesOnly, ...row }, { now: NOW });
    assert.equal(ws.voteOpenOf(out), false, JSON.stringify(row));
    return [out.stage, out.line];
  };
  assert.deepEqual(notYet({ check_state: 'pending' }), ['checking', { code: 'conflict_on_yes' }]);
  assert.deepEqual(notYet({ check_state: 'running', check_phase: 'testing' }), ['checking', { code: 'conflict_on_yes' }]);
  assert.deepEqual(notYet({ check_state: 'failing', failed_checks: 2 }), ['checking', { code: 'checks_failing', failing: 2 }]);
  assert.deepEqual(notYet({ check_state: 'passing', reviewed_head_sha: 'new', checks_commit_sha: 'old' }),
    ['checking', { code: 'conflict_on_yes' }], 'a pass of another head says nothing of this one');
  assert.deepEqual(notYet({ check_state: 'passing', first_version: true }), ['checking', { code: 'conflict_on_yes' }]);
  assert.deepEqual(notYet({
    check_state: 'passing', reviewed_head_sha: 'h1', checks_commit_sha: 'h1', checks_at: NOW.toISOString(),
    shots_state: 'exploring', shots_run_id: 'r'.repeat(32), shots_updated_at: NOW.toISOString(),
    shots_detail: { headSha: 'h1', required: true },
  }), ['checking', { code: 'conflict_on_yes' }], 'its shots are still being taken');
  // A request whose change it is reads the same, from its own facts row's
  // columns: the request's row is the change's (deriveFacts, withBot).
  const facts = { proposal_status: 'promoted', integration_merges_clean: false, integration_block_reasons: ['awaiting_approval'] };
  const step = (row) => {
    const out = derive({ ...facts, ...row });
    return [out.stage, out.line];
  };
  assert.deepEqual(step({ check_state: 'pending' }), ['checking', { code: 'conflict_on_yes' }]);
  assert.deepEqual(step({ check_state: 'failing', failed_checks: 1 }), ['checking', { code: 'checks_failing', failing: 1 }]);
  assert.deepEqual(step({ check_state: 'passing', first_version: true }), ['checking', { code: 'conflict_on_yes' }]);
  assert.deepEqual(step({ check_state: 'passing', reviewed_head_sha: 'b', checks_sha: 'a' }), ['checking', { code: 'conflict_on_yes' }]);
  assert.deepEqual(step({ check_state: 'passing' }), ['up_for_vote', { code: 'conflict_on_yes' }]);
  // A passing change that has since stopped merging cleanly moves back to
  // waiting, and is not up for a vote.
  const moved = ws.deriveChange({ status: 'promoted', check_state: 'passing',
    integration_merges_clean: false, integration_block_reasons: ['integrating'] }, { now: NOW });
  assert.deepEqual([moved.stage, moved.line], ['checking', { code: 'syncing' }]);
  // A conflict the platform gave up on is its author's.
  assert.deepEqual(ws.deriveChange({ status: 'promoted', check_state: 'pending', integration_merges_clean: false,
    integration_block_reasons: ['unresolvable'] }, { now: NOW }).line, { code: 'sync_wait' });
  // Failing checks after the free resolution was spent stay failing: the fix
  // is what is owed, not a sync.
  const failed = ws.deriveChange({ status: 'promoted', check_state: 'failing', merge_conflict_state: 'conflict',
    integration_block_reasons: ['checks_failing'] }, { now: NOW });
  assert.deepEqual(failed.line, { code: 'checks_failing' });
  // ...but while the lane is catching that stale verdict up, it is syncing.
  assert.deepEqual(ws.deriveChange({ status: 'promoted', check_state: 'failing', integration_merges_clean: false,
    integration_block_reasons: ['integrating'] }, { now: NOW }).line, { code: 'syncing' });
});

test('the new wait words are the catalog\'s, keyed by the same entries', () => {
  const core = require('../frontend/locales/en/core.json');
  assert.equal(ws.lineSays({ line: { code: 'checks_running', minutes: 1 } }),
    core['work.line.checksRunning_one'].text.replace('{{count}}', '1'));
  assert.equal(ws.lineSays({ line: { code: 'checks_running', minutes: 5 } }),
    core['work.line.checksRunning_other'].text.replace('{{count}}', '5'));
  assert.equal(ws.lineSays({ line: { code: 'sync_wait' } }), core['work.line.syncWait'].text);
  assert.equal(ws.stageSays({ stage: 'checking', line: { code: 'syncing' } }), core['work.stage.syncing'].text);
  assert.equal(ws.lineSays({ line: { code: 'conflict_on_yes' } }), core['work.line.conflictOnYes'].text);
  assert.equal(ws.lineSays({ line: { code: 'shots' } }), core['work.line.shots'].text);
});

test('a change waiting only on its screenshots says so in its stage word, not Checking', () => {
  const core = require('../frontend/locales/en/core.json');
  const held = { stage: 'checking', line: { code: 'shots' } };
  assert.deepEqual(ws.phrasesOf(held), {
    stage: { id: 'core:work.stage.shots' },
    stageOthers: { id: 'core:work.stage.shots' },
    line: { id: 'core:work.line.shots' },
  });
  assert.equal(core['work.stage.shots'].text, 'Taking screenshots');
  assert.equal(ws.stageSays(held), 'Taking screenshots');
  assert.equal(ws.stageSays(held, { yours: false }), 'Taking screenshots');
  assert.equal(ws.says(held), 'Taking screenshots · Tests passed: only the before and after screenshots are left');
  // Tests still running, or failing, are still Checking.
  assert.equal(ws.stageSays({ stage: 'checking' }), core['work.stage.checking'].text);
  assert.equal(ws.stageSays({ stage: 'checking', line: { code: 'checks_running', minutes: 3 } }), core['work.stage.checking'].text);
  assert.equal(ws.stageSays({ stage: 'checking', line: { code: 'checks_failing' } }), core['work.stage.checking'].text);
});

test('#6528: a passing change reads Checking until its before & after shots settle, then rings ready', () => {
  const head = 'a'.repeat(40);
  const change = {
    proposal_session_id: 50, proposal_at: ago(60), checks_sha: head, reviewed_head_sha: head,
    verdict: 'ready', build_ok: true, proposal_status: 'promoted', check_state: 'passing',
  };
  const shooting = {
    shots_state: 'exploring', shots_run_id: 'r'.repeat(32),
    shots_detail: { headSha: head, required: true }, shots_updated_at: ago(5), checks_at: ago(5),
  };
  const held = derive({ ...change, ...shooting });
  assert.deepEqual([held.stage, held.line, held.whoseMove], ['checking', { code: 'shots' }, 'bot']);
  assert.equal(ws.bellOf(held, held), null, 'staying in checking rings nothing');
  const vote = derive({ ...change, ...shooting, shots_state: 'verified' });
  assert.deepEqual([vote.stage, vote.whoseMove], ['up_for_vote', 'group']);
  assert.equal(ws.bellOf(held, vote), 'ready');
});

test('a change of stage rings: needs you, ready to vote, stopped, live; a moved line rings nothing', () => {
  assert.equal(ws.bellOf({ stage: 'reading' }, { stage: 'waiting_for_you', why: 'question' }), 'needs_you');
  assert.equal(ws.bellOf({ stage: 'waiting_for_you', why: 'question' }, { stage: 'waiting_for_you', why: 'question' }), null);
  assert.equal(ws.bellOf({ stage: 'waiting_for_you', why: 'question' }, { stage: 'waiting_for_you', why: 'plan' }), 'needs_you');
  assert.equal(ws.bellOf({ stage: 'checking' }, { stage: 'up_for_vote' }), 'ready');
  assert.equal(ws.bellOf({ stage: 'building' }, { stage: 'stopped', reason: 'build_failed' }), 'stopped');
  assert.equal(ws.bellOf({ stage: 'going_live' }, { stage: 'live' }), 'live');
  assert.equal(ws.bellOf({ stage: 'reading', line: { code: 'queued' } }, { stage: 'reading' }), null);
  assert.equal(ws.bellOf(null, { stage: 'building' }), null);
});

test('an instance key names what it is about', async () => {
  const db = { query: async (sql, params) => {
    if (/FROM homeroom_bot_runs WHERE id/.test(sql)) return { rows: [{ app_id: 4, issue_number: params[0] + 1 }] };
    if (/FROM work_states WHERE app_id/.test(sql)) return { rows: [{ app_id: 4, item_kind: 'request', item_ref: 12, session_id: 9 }] };
    return { rows: [] };
  } };
  assert.deepEqual(await ws.itemsOf(db, { machine: 'bot-request', key: 'request:4:12' }), [{ appId: 4, issueNumber: 12 }]);
  assert.deepEqual(await ws.itemsOf(db, { machine: 'bot-build', key: 'run:41@w123' }), [{ appId: 4, issueNumber: 42 }]);
  assert.deepEqual(await ws.itemsOf(db, { machine: 'proposal', key: 'session:9' }), [{ sessionId: 9 }]);
  assert.deepEqual(await ws.itemsOf(db, { machine: 'app-delivery', key: 'app:4' }), [{ appId: 4, issueNumber: 12 }]);
  assert.deepEqual(await ws.itemsOf(db, { machine: 'bot-dm', key: 'user:3' }), [], 'a machine that moves no request');
});

// 5 Oct 2026 (Page Turners), kept in the stored stage on 5 Nov: a request
// filed or queued while its project's first version is not live waits for
// it, by the bot's own rule (homeroom-bot.js heldForFirstVersion, which
// refresh reads), and its second line says so on every screen.
test('a request waiting for its project\'s first version says so', () => {
  const held = derive({ queue_id: 3, enqueued_at: ago(5), queue_place: 2, verdict: null, run_at: null, mode: null, held_first_version: true });
  assert.deepEqual([held.stage, held.line], ['reading', { code: 'first_version_wait' }]);
  assert.equal(ws.stageSays(held), 'Not started yet');
  assert.equal(ws.lineSays(held), 'Waiting for the first version to go live');
  // Once it is being read, the hold is over.
  const reading = derive({ queue_id: 3, started_at: ago(1), enqueued_at: ago(5), verdict: null, run_at: null, mode: null, held_first_version: true });
  assert.equal(reading.stage, 'reading');
  assert.notDeepEqual(reading.line, { code: 'first_version_wait' });
});

// #6600: a takeover Homeroom bot runs on a change is that change's update,
// and one whose last attempt failed says so.
test('#6600: a takeover running says the bot is fixing it, and a failed one says it could not', () => {
  const failing = { stage: 'checking', since: '2026-11-11T17:00:00.000Z', line: { code: 'checks_failing', failing: 3 } };
  const running = ws.withUpdate(failing, { coming: 'running' });
  assert.deepEqual([running.stage, running.line], ['building', { code: 'fixing' }]);
  assert.equal(ws.lineSays(running), 'Fixing what its tests found');
  // A vote it would have asked for is held as an update, as any running one.
  const vote = { stage: 'up_for_vote', since: '2026-11-11T17:00:00.000Z', line: null };
  assert.deepEqual(ws.withUpdate(vote, { coming: 'running' }).line, { code: 'revising' });
  // Anything else is left as it is.
  assert.equal(ws.withUpdate({ stage: 'going_live' }, { coming: 'running' }).stage, 'going_live');
  // A queued update holds only a vote (#6545).
  assert.deepEqual(ws.withUpdate(vote, { coming: 'queued' }).line, { code: 'update_queued' });
  assert.deepEqual(ws.withUpdate(failing, { coming: 'queued' }).line, { code: 'checks_failing', failing: 3 });
  // Its last attempt failed: the change keeps its stage, its line saying so.
  const failed = ws.withUpdate(failing, { failed: 'the failing check is still failing' });
  assert.deepEqual([failed.stage, failed.line], ['checking', { code: 'bot_fix_failed' }]);
  assert.equal(ws.says(failed), "Checking · Homeroom bot couldn't fix it");
  // A running one wins over an older failure, and a passing change is untouched.
  assert.deepEqual(ws.withUpdate(failing, { coming: 'running', failed: 'x' }).line, { code: 'fixing' });
  assert.equal(ws.withUpdate({ stage: 'up_for_vote', line: null }, { failed: 'x' }).line, null);
  // The stored state of a request's own change reads the same through derive.
  const held = derive({
    proposal_status: 'promoted', proposal_at: ago(20), check_state: 'failing',
    update_failed: 'the failing check is still failing',
  });
  assert.deepEqual([held.stage, held.line], ['checking', { code: 'bot_fix_failed' }]);
  const lc = derive({
    lc_status: 'promoted', lc_promoted_at: ago(20), lc_check_state: 'failing', lc_update_failed: 'it did not finish',
  });
  assert.deepEqual([lc.stage, lc.line], ['checking', { code: 'bot_fix_failed' }]);
});

// #6807: a change whose failing check is not its own, while Homeroom bot is
// getting that check fixed in another request, is the bot still working:
// Checking, with Fixing for the stage word.
test('#6807: a change waiting on a fix for the check it fails on reads Fixing', () => {
  const mapped = derive({ proposal_status: 'promoted', check_state: 'failing', flake_fixing: true });
  assert.deepEqual([mapped.stage, mapped.line], ['checking', { code: 'fixing_check' }]);
  assert.equal(ws.placeFor(mapped, { own: true }), 'waiting', 'Waiting, not Needs you');
  assert.deepEqual(ws.phrasesOf(mapped), {
    stage: { id: 'core:work.stage.fixing' },
    stageOthers: { id: 'core:work.stage.fixing' },
    line: { id: 'core:work.line.fixingCheck' },
  });
  const core = JSON.parse(fs.readFileSync(path.join(ROOT, 'frontend/locales/en/core.json'), 'utf8'));
  assert.equal(core['work.stage.fixing'].text, ws.stageSays(mapped));
  assert.equal(core['work.line.fixingCheck'].text, ws.lineSays(mapped));
  assert.equal(ws.lineSays(mapped), 'Fixing the check it fails on', 'the bot tab\'s second line');
  // The change's own facts: a failing verdict with an open wait.
  const row = {
    status: 'promoted', check_state: 'failing', promoted_at: ago(20), checks_at: ago(18),
    reviewed_head_sha: 'a'.repeat(40), checks_commit_sha: 'a'.repeat(40),
  };
  const fixing = ws.deriveChange({ ...row, flake_fixing: true }, { now: NOW });
  assert.deepEqual([fixing.stage, fixing.line], ['checking', { code: 'fixing_check' }]);
  assert.equal(ws.deriveChange({ ...row, flake_fixing: false }, { now: NOW }).line.code, 'checks_failing', 'no wait: as today');
  // A takeover whose last attempt failed says nothing over it: the fix for
  // the check that fails without the change is not the change's own.
  assert.deepEqual(ws.withUpdate(fixing, { coming: null, failed: 'it did not finish' }).line, { code: 'fixing_check' });
  // A request draws the same state.
  const request = ws.derive({ app_id: 1, issue_number: 7, request_closed: false,
    proposal_status: 'promoted', proposal_at: ago(20), check_state: 'failing', checks_at: ago(18),
    checks_sha: 'a'.repeat(40), reviewed_head_sha: 'a'.repeat(40), flake_fixing: true }, { now: NOW });
  assert.deepEqual([request.stage, request.line], ['checking', { code: 'fixing_check' }]);
});

// #6821 (18 Nov 2026): a change whose votes are in is never asked to be voted
// on again while it catches up with main. The merge queue stores
// 'awaiting_approval' until it measures the change again, and that stale
// reason used to keep the stored row on up_for_vote while the page, which
// reads the live merge gate, said Approved and syncing with main.
test('#6821: a change whose votes are in and waits to sync reads Syncing with main', () => {
  const row = {
    status: 'promoted', check_state: 'passing', reviewed_head_sha: 'h', checks_commit_sha: 'h',
    integration_merges_clean: false, integration_block_reasons: ['awaiting_approval'],
  };
  const change = (extra) => ws.deriveChange({ ...row, ...extra }, { now: NOW });
  const before = change({});
  assert.deepEqual([before.stage, before.line], ['up_for_vote', { code: 'conflict_on_yes' }],
    'with no yes yet, only a yes can move it');
  assert.equal(ws.voteOpenOf(before), true);

  const voted = change({ votes_in: true });
  assert.deepEqual([voted.stage, voted.line], ['checking', { code: 'syncing' }]);
  assert.equal(ws.stageSays(voted), 'Syncing with main');
  assert.equal(ws.lineSays(voted), null);
  assert.equal(ws.voteOpenOf(voted), false, 'nothing asks for a vote it already had');
  assert.deepEqual([change({ votes_in: true, check_state: 'pending' }).stage,
    change({ votes_in: true, check_state: 'pending' }).line], ['checking', { code: 'syncing' }],
  'its checks still running: it is syncing, not a vote');

  // Its author's reasons are kept: a check failing after the yes is still
  // the author's to fix.
  const failing = change({ votes_in: true, check_state: 'failing', integration_block_reasons: ['awaiting_approval', 'checks_failing'] });
  assert.deepEqual([failing.stage, failing.line], ['checking', { code: 'checks_failing' }]);
  // A change with no other reason catches up as syncing too.
  assert.deepEqual(change({ votes_in: true, integration_block_reasons: [] }).line, { code: 'syncing' });
  // Without a vote owed it is unchanged: a conflict it does not wait to sync
  // on reads as it always did.
  assert.deepEqual([change({ votes_in: true, integration_merges_clean: true }).stage,
    change({ votes_in: true, integration_merges_clean: true }).line], ['going_live', null]);

  // A request whose lead change is the same reads the same, from its own step.
  const facts = {
    integration_merges_clean: false, integration_block_reasons: ['awaiting_approval'],
    reviewed_head_sha: 'h', checks_sha: 'h', check_state: 'passing',
  };
  const step = (extra) => {
    const out = derive({ proposal_status: 'promoted', ...facts, ...extra });
    return [out.stage, out.line];
  };
  assert.deepEqual(step({}), ['up_for_vote', { code: 'conflict_on_yes' }]);
  assert.deepEqual(step({ votes_in: true }), ['checking', { code: 'syncing' }]);
  const asRequest = derive({ proposal_status: 'promoted', ...facts, votes_in: true });
  assert.equal(ws.voteOpenOf(asRequest), false);
  assert.notEqual(asRequest.stage, 'up_for_vote');
});

// 19 Nov 2026 (docs/plans/bot-one-model.md, step 1's last reader): the
// session of the bot's own build that came to nothing links the request it
// built (homeroom-bot-live.js), and stays paused until Try again proposes it
// or starts over. It read as "a change somebody made for it": Building, the
// builder's move, while the App tab's own decider said Stopped. Its run says
// what came of it.
test('the bot\'s own stopped build is stopped, never a change somebody is building', () => {
  const stopped = {
    verdict: 'ready', build_ok: false, build_error: 'the change was built but could not be proposed: Server is restarting',
    build_session_id: 88, lc_id: 88, lc_status: 'paused', lc_by: null, first_version: true,
  };
  const out = derive(stopped);
  assert.deepEqual([out.stage, out.reason, out.whoseMove], ['stopped', 'build_failed', 'requester']);
  const blocked = derive({ ...stopped, build_error: 'blocked: needs a payment provider' });
  assert.deepEqual([blocked.stage, blocked.why], ['waiting_for_you', 'needs_detail']);
  // A change of somebody else's for it, or a build of the bot's that has not
  // come to anything yet, is still where it stands.
  const other = derive({ ...stopped, lc_id: 99 });
  assert.deepEqual([other.stage, other.whoseMove], ['building', 'builder']);
  assert.equal(derive({ ...stopped, lc_id: 99, lc_by: 'maya' }).line.code, 'claimed');
  assert.equal(derive({ ...stopped, build_ok: true }).stage, 'building', 'built, its proposal not recorded yet');
});

// 19 Nov 2026: the "new proposal to vote on" ping is rung from the stored
// row, as the requester's bell is: when a change's row opens for votes
// (vote_open turns true), never on a predicate of its own inside the
// transition that settled its checks.
test('a change whose row opens for votes asks its voters, once, and nothing else does', async () => {
  const notifications = require('../src/services/notifications');
  const asked = [];
  const real = notifications.createPrProposedNotifications;
  notifications.createPrProposedNotifications = async (_db, args) => {
    asked.push(args);
    return [{ id: 901, user_id: 5 }, { id: 902, user_id: 6 }];
  };
  const db = { async query() { return { rows: [] }; } };
  try {
    const opened = {
      appId: 3, kind: 'change', ref: 41, sessionId: 41,
      state: { stage: 'up_for_vote', voteOpen: true, requesterId: 9 }, prev: { stage: 'checking', voteOpen: false },
    };
    const pushes = await ws.pushesOf(db, [opened], { cards: false });
    assert.deepEqual(asked, [{ appId: 3, sessionId: 41, proposerId: 9 }], 'its author is the proposer, left out');
    assert.deepEqual(pushes.filter((p) => p.data?.type === 'notification_new'), [
      { kind: 'user', routing: { userId: 5 }, data: { type: 'notification_new', notificationId: 901 } },
      { kind: 'user', routing: { userId: 6 }, data: { type: 'notification_new', notificationId: 902 } },
    ], 'their open tabs hear of each row');
    // A first row already open (the sweep seeding one) asks too; one that
    // stays open, is not open, or is a request's row asks nothing.
    asked.length = 0;
    await ws.pushesOf(db, [
      { ...opened, ref: 42, sessionId: 42, prev: null },
      { ...opened, ref: 43, sessionId: 43, prev: { stage: 'up_for_vote', voteOpen: true } },
      { ...opened, ref: 44, sessionId: 44, state: { stage: 'going_live', voteOpen: false, requesterId: 9 } },
      { ...opened, ref: 45, sessionId: 45, state: { stage: 'checking', voteOpen: false, requesterId: 9 } },
      { ...opened, kind: 'request', ref: 7, issueNumber: 7, sessionId: 46 },
    ], { cards: false });
    assert.deepEqual(asked.map((a) => a.sessionId), [42]);
  } finally {
    notifications.createPrProposedNotifications = real;
  }
  // The ping reads the same row: open for votes, and nothing of its own.
  const rule = fs.readFileSync(path.join(ROOT, 'src/workflow/rules/proposal-notifications.ts'), 'utf8');
  assert.match(rule, /SELECT 1 FROM work_states ws\s+WHERE ws\.app_id = \$2 AND ws\.item_kind = 'change' AND ws\.item_ref = \$3 AND ws\.vote_open/);
  assert.doesNotMatch(rule, /voteReadySql|firstVersionSql/);
  // Nothing else rings it: not the transitions that settle a change's checks
  // or its conflict, nor a manifest PR's route.
  for (const file of ['src/workflow/proposal/machine.ts', 'src/workflow/preview/machine.ts', 'src/workflow/merge-queue/machine.ts', 'src/services/rename-pr.js']) {
    assert.doesNotMatch(fs.readFileSync(path.join(ROOT, file), 'utf8'), /createPrProposedNotifications\(/, file);
  }
});

// ── Track 2 of the architecture pass (19 Nov 2026) ──────────────────────

// T2.1: a closed change session is 'archived', never 'closed'. A request
// whose bot change was closed read "Not started yet"; a person's change for
// it was skipped whenever the bot's newest proposal had any status.
test('T2.1: a closed bot change stops its request; a person\'s change beside it is where it stands', () => {
  const built = { verdict: 'ready', build_ok: true, run_proposal: 500, proposal_session_id: 500, proposal_at: ago(20) };
  const out = derive({ ...built, proposal_status: 'archived', proposal_closed_at: ago(5) });
  assert.deepEqual([out.stage, out.reason, out.whoseMove], ['stopped', 'change_closed', 'requester']);
  assert.equal(ws.stageSays(out), 'Stopped: its change was closed');
  // Taken back to Underway, with nobody's change for it: worked on again.
  for (const status of ['active', 'paused']) {
    const again = derive({ ...built, proposal_status: status });
    assert.deepEqual([again.stage, again.whoseMove], ['building', 'builder'], status);
  }
  // A person's change up for a vote beside the bot's closed (or unpromoted) one.
  for (const status of ['archived', 'active', 'paused']) {
    const theirs = derive({
      ...built, proposal_status: status, lc_id: 600, lc_status: 'promoted', lc_by: 'maya',
      lc_facts: { id: 600, status: 'promoted', check_state: 'passing', promoted_at: ago(10) },
    });
    assert.equal(theirs.stage, 'up_for_vote', `beside a bot change ${status}`);
  }
  // The bot's own old build session is not a person's change.
  assert.equal(derive({ ...built, proposal_status: 'archived', lc_id: 77, lc_status: 'paused', lc_by: null }).reason, 'change_closed');
  // A newer look decides first: a question asked since.
  const asked = derive({ ...built, proposal_status: 'archived', verdict: 'question', run_proposal: null });
  assert.deepEqual([asked.stage, asked.why], ['waiting_for_you', 'question']);
  // A request closed with it is closed.
  assert.equal(derive({ ...built, proposal_status: 'archived', request_closed: true }).stage, 'closed');
  // The App tab's steps say Stopped for a first version whose change closed.
  const progress = require('../src/services/homeroom-bot-progress');
  assert.equal(progress.firstVersionStageOf(derive({ ...built, proposal_status: 'archived', first_version: true })), 'stopped');
});

// T2.2: a build that ran out of building credit leaves its request owed in
// the bot's queue (credit_wait); a failed plan's read is owed too
// (plan_retry). Its session (archived, paused) is not where it stands.
test('T2.2: a credit wait is Ready to build, waiting for credit; a plan read again is Trying the plan again', () => {
  const waited = { verdict: 'ready', build_ok: null, build_session_id: 80, queue_id: 9, enqueued_at: ago(3) };
  for (const buildStatus of ['archived', 'paused', 'active']) {
    const out = derive({ ...waited, build_status: buildStatus, queue_reason: 'credit_wait' });
    assert.deepEqual([out.stage, out.line], ['building', { code: 'credit_wait' }], buildStatus);
    assert.equal(ws.says(out), 'Ready to build · Waiting for building credit. Homeroom bot picks this up again by itself.');
    assert.equal(ws.busyNow(out), false, 'nothing of the bot\'s runs this minute');
    assert.deepEqual(ws.botWorkOf(out), { what: 'queued', since: out.since }, 'asking the bot again is refused: it is the bot\'s');
    assert.equal(ws.placeFor(out, { requester: true }), 'waiting');
  }
  const retry = derive({ ...waited, build_status: 'archived', queue_reason: 'plan_retry' });
  assert.deepEqual([retry.stage, retry.line], ['planning', { code: 'retry_plan' }]);
  assert.equal(ws.lineSays(retry), 'Trying the plan again');
  const progress = require('../src/services/homeroom-bot-progress');
  assert.equal(progress.firstVersionStageOf(derive({ ...waited, build_status: 'paused', queue_reason: 'credit_wait' })), 'build_queued');
});

// T2.9: a plan that could not be written reads as tried again until its
// retry is queued (or the grace is up), never as a stop for a moment.
test('T2.9: a failed plan the bot reads again by itself is never a stop on the way', () => {
  const failed = { verdict: 'ready', build_ok: false, build_error: 'no plan could be written (the turn ended)', build_session_id: 81, build_last_activity: ago(2) };
  assert.deepEqual(derive(failed).line, { code: 'retry_plan' });
  assert.equal(derive({ ...failed, build_last_activity: ago(30) }).stage, 'stopped', 'no retry came: stopped');
  assert.equal(derive({ ...failed, run_read_reason: 'plan_retry' }).stage, 'stopped', 'the retry itself failed: stopped');
});

test('T2.9: one decoder of a stop, read by the note, the track, the standing, the stage and the push', () => {
  const decode = require('../src/services/bot-stop-cause');
  const dm = require('../src/services/homeroom-bot-dm');
  const track = require('../src/services/homeroom-bot-track');
  const cases = [
    ['the build ran past its time limit (finished after a restart)', 'time', 'time', 'build_time'],
    ['the build was restarted in the middle of each of its last 3 tries', 'restarts', 'restarts', 'build_restart'],
    ['the change was built but could not be proposed: nope', 'unproposed', 'unproposed', 'build_not_proposed'],
    ["couldn't push the build's commit (gave up)", 'push_gave_up', 'not_pushed', 'build_push_gave_up'],
    ['no plan could be written (the turn ended)', 'plan', 'plan', 'build_no_plan_stopped'],
    ['credit_wait', 'credit', 'credit', 'build_credit'],
    ['stopped: by @maya', 'stopped', 'stopped', 'stopped_by'],
    ['something odd', 'other', 'build_failed', 'build_other'],
  ];
  for (const [error, cause, trackCode, said] of cases) {
    assert.equal(decode.buildCause(error).cause, cause, error);
    assert.equal(dm.buildFailedCause(error).cause, cause, `the note reads the same: ${error}`);
    assert.equal(track.buildStopWhy(error), trackCode, `the track reads the same: ${error}`);
    const stored = decode.causeOf({ next: { stage: 'stopped', reason: 'build_failed' }, run: { build_error: error } });
    assert.equal(decode.saidOfCause(stored), said, `the push says the same: ${error}`);
  }
  assert.equal(decode.buildCause('stopped: by @maya').by, 'maya');
  assert.equal(dm.buildFailedCause('stopped: by @maya').by, 'maya');
  // The DM's words for the two new causes, and no Try again for either.
  assert.match(dm.buildFailedWords('credit_wait'), /building credit/);
  assert.equal(dm.buildFailedWords('stopped: by @maya'), '@maya stopped me while I was building this.');
  for (const reason of ['credit_wait', 'stopped: by @maya']) {
    const said = dm.dmText('build_failed', { reason }, { appName: 'Plate', firstVersion: true, threaded: true });
    assert.doesNotMatch(said, /Try again/, `nothing to tap: ${reason}`);
  }
  // A failed read, a fix stopped, a closed change and a stall.
  for (const [reason, cause, sayIt] of [['look_failed', 'look_failed', 'look_failed'], ['fix_stopped', 'fix_stopped', 'checks'],
    ['change_closed', 'change_closed', 'change_closed'], ['stalled', 'stalled', 'build_no_start']]) {
    const c = decode.causeOf({ next: { stage: 'stopped', reason }, run: {} });
    assert.equal(c.cause, cause);
    assert.equal(ws.bellSaid('stopped', { stage: 'stopped', reason, standing: { cause } }), sayIt);
  }
  assert.equal(decode.causeOf({ next: { stage: 'stopped', reason: 'look_failed' }, run: { error: 'the read timed out' } }).cause, 'time');
  // A row from before the cause was stored says its reason, never "while I was building".
  assert.equal(ws.bellSaid('stopped', { stage: 'stopped', reason: 'look_failed' }), 'look_failed');
  assert.equal(ws.bellSaid('stopped', { stage: 'stopped', reason: 'change_closed' }), 'change_closed');
  // The stage word says a plan and a person's stop.
  assert.equal(ws.stageSays({ stage: 'stopped', reason: 'build_failed', standing: { cause: 'plan' } }), 'Stopped: the plan couldn\'t be written');
  assert.equal(ws.stageSays({ stage: 'stopped', reason: 'build_failed', cause: 'stopped', causeNames: ['maya'] }), 'Stopped by @maya');
  // A stop its requester made rings them nothing.
  const item = { stage: 'stopped', reason: 'build_failed', standing: { cause: 'stopped', causeNames: ['maya'] } };
  assert.equal(ws.quietBell('stopped', { requester_username: 'maya' }, item), true);
  assert.equal(ws.quietBell('stopped', { requester_username: 'ben' }, item), false);
});

// T2.10, T2.11: what a person verdict waits on, and a build found impossible
// as written, are causes of their own: the stage, the pill and the push say them.
test('T2.10, T2.11: a hand-back says who or what it waits on', () => {
  const decode = require('../src/services/bot-stop-cause');
  const decide = { stage: 'waiting_for_you', why: 'decide' };
  const kind = (run, extra = {}) => decode.causeOf({ next: decide, run, handBack: decode.handBackOf({ run, ...extra }) });
  assert.deepEqual(kind({}), { cause: 'requester' });
  assert.deepEqual(kind({}, { deciders: ['ada'] }), { cause: 'others', names: ['ada'] });
  assert.deepEqual(kind({ go_ahead_blocker: 'operator_work' }), { cause: 'operator_work' });
  assert.deepEqual(kind({ go_ahead_blocker: 'destructive_db' }, { deciders: ['ada'] }), { cause: 'destructive_db' });
  assert.deepEqual(kind({ about_platform: true }), { cause: 'platform' });
  assert.deepEqual(kind({}, { offers: [{ kind: 'move_request' }] }), { cause: 'other_project' });
  assert.deepEqual(kind({ wrong_project: true }), { cause: 'wrong_project' });
  assert.deepEqual(kind({}, { offers: [{ kind: 'close_request' }] }), { cause: 'close' });
  const words = (cause, names = []) => ws.stageSays({ ...decide, standing: { cause, causeNames: names } });
  assert.equal(words('requester'), 'Waiting for you to decide');
  assert.equal(words('others', ['ada']), 'Waiting for @ada to decide');
  assert.equal(words('others', ['ada', 'ben']), 'Waiting for the project\'s admins to decide');
  assert.equal(words('operator_work'), 'Waiting on setup outside the app');
  assert.equal(words('platform'), 'About Homeroom itself: put it on Homeroom\'s board?');
  assert.equal(ws.stageSays({ ...decide, standing: { cause: 'platform' } }, { yours: false }), 'About Homeroom itself');
  assert.equal(words('wrong_project'), 'Filed on the wrong project: close it?');
  const bell = (cause) => ws.bellSaid('needs_you', { ...decide, standing: { cause } });
  assert.deepEqual(['requester', 'others', 'operator_work', 'destructive_db', 'platform', 'other_project', 'wrong_project', 'close'].map(bell),
    ['decide', 'decide_others', 'decide_setup', 'decide_person', 'platform', 'elsewhere', 'wrong_project', 'close']);
  // T2.11: blocked is not empty.
  const detail = { stage: 'waiting_for_you', why: 'needs_detail' };
  const blocked = decode.causeOf({ next: detail, run: { build_error: 'blocked: needs a payment provider' } });
  assert.deepEqual(blocked, { cause: 'blocked' });
  assert.equal(ws.bellSaid('needs_you', { ...detail, standing: blocked }), 'blocked');
  assert.equal(ws.bellSaid('needs_you', { ...detail, standing: { cause: 'empty' } }), 'empty');
  assert.equal(ws.stageSays({ ...detail, standing: blocked }), 'Can\'t be built as written: add detail');
  // The standing carries it, with the names (who decides, who stopped it).
  const standing = ws.requestStandingOf({
    row: { run_id: 40 }, runs: [{ verdict: 'person', go_ahead_blocker: null }], next: decide, deciders: ['ada'],
  });
  assert.deepEqual([standing.cause, standing.causeNames, standing.runId], ['others', ['ada'], 40]);
  const shaped = ws.shapeOf({ appId: 1, kind: 'request', ref: 7, issueNumber: 7, ...decide, standing });
  assert.deepEqual(shaped.words.stage, { id: 'core:work.handBack.others', values: { username: 'ada' } });
  assert.deepEqual([shaped.cause, shaped.causeNames, shaped.runId], ['others', ['ada'], 40]);
});

// T1.7 (Track 1): an approved change GitHub's checks never let through.
test('a merge stuck on GitHub\'s checks is Stuck going live, and says it waits for a move', () => {
  const out = ws.deriveChange({
    status: 'promoted', check_state: 'passing', promoted_at: ago(60),
    integration_block_reasons: ['github_checks_failing', 'github_stuck'],
  }, { now: NOW });
  assert.deepEqual([out.stage, out.line], ['going_live', { code: 'github_stuck' }]);
  assert.equal(ws.says(out), 'Stuck going live · GitHub\'s checks never passed. It waits until the change or main moves.');
});

// T2.12: a first version's shots hold it as anybody's change's do.
test('T2.12: a first version still being shot is Taking screenshots, not Going live', () => {
  const fresh = new Date(NOW.getTime() - 5 * 60 * 1000).toISOString();
  const change = {
    status: 'promoted', check_state: 'passing', first_version: true, promoted_at: ago(20), checks_at: fresh,
    reviewed_head_sha: 'abc', checks_commit_sha: 'abc',
    shots_state: 'exploring', shots_run_id: 4, shots_detail: { headSha: 'abc' }, shots_updated_at: fresh,
  };
  assert.deepEqual(ws.deriveChange(change, { now: NOW }).line, { code: 'shots' });
  assert.deepEqual(ws.deriveChange({ ...change, shots_state: 'verified' }, { now: NOW }).line, { code: 'first_version' });
});

// T2.7: each row says when it next moves by time alone; the sweep reads
// those, not every open row.
test('T2.7: a row\'s due time is when it moves by time alone', () => {
  const at = (iso) => Date.parse(iso);
  const starting = { stage: 'building', line: { code: 'starting' } };
  assert.equal(at(ws.dueOf({ state: starting, row: { run_at: ago(5) }, now: NOW })), at(ago(5)) + 15 * 60 * 1000);
  const reply = { stage: 'reading', line: { code: 'reply', soon: true } };
  assert.equal(at(ws.dueOf({ state: reply, row: { reply_at: ago(1) }, now: NOW })), at(ago(1)) + 2 * 60 * 1000);
  assert.equal(ws.dueOf({ state: reply, row: { reply_at: ago(1), queue_id: 3 }, now: NOW }), null, 'a queued read moves by its marks');
  const until = new Date(NOW.getTime() + 3 * 60 * 60 * 1000).toISOString();
  assert.equal(at(ws.dueOf({ state: { stage: 'reading', line: { code: 'on_hold', until } }, now: NOW })), at(until) + 1000);
  const claimed = { stage: 'building', line: { code: 'claimed', by: 'maya' } };
  assert.equal(at(ws.dueOf({ state: claimed, row: { claimed_by: 'maya', claimed_at: ago(60) }, now: NOW })), at(ago(60)) + 7 * 24 * 60 * 60 * 1000);
  assert.equal(ws.dueOf({ state: claimed, row: { claimed_by: null }, now: NOW }), null, 'a person building their change does not lapse');
  assert.equal(at(ws.dueOf({ state: { stage: 'checking', line: { code: 'checks_running', minutes: 4 } }, now: NOW })), NOW.getTime() + 60 * 1000);
  const expires = new Date(NOW.getTime() + 24 * 60 * 60 * 1000).toISOString();
  assert.equal(at(ws.dueOf({ state: { stage: 'waiting_for_you', why: 'decide' }, offers: [{ expiresAt: expires }], now: NOW })), at(expires) + 1000);
  assert.equal(ws.dueOf({ state: { stage: 'stopped', reason: 'build_failed' }, now: NOW }), null, 'a stop moves only by its records');
  assert.equal(ws.dueOf({ state: { stage: 'closed' }, offers: [{ expiresAt: expires }], now: NOW }), null);
  // A change's shots hold its vote 45 minutes at most.
  const fresh = new Date(NOW.getTime() - 5 * 60 * 1000).toISOString();
  const shots = { status: 'promoted', checks_at: fresh, reviewed_head_sha: 'abc', shots_state: 'exploring', shots_run_id: 4, shots_detail: { headSha: 'abc' }, shots_updated_at: fresh };
  assert.equal(at(ws.dueOf({ state: { stage: 'checking', line: { code: 'shots' } }, change: shots, now: NOW })), at(fresh) + 45 * 60 * 1000 + 1000);
  // Never in the past: a due already passed is read on the next pass.
  assert.equal(at(ws.dueOf({ state: starting, row: { run_at: ago(60) }, now: NOW })), NOW.getTime() + 30 * 1000);
});

test('T2.7: a request that moves in or out of a line marks its project\'s waiting ones', async () => {
  const marks = [];
  const db = { async query(sql, params) { marks.push([sql.includes('work_state_mark'), params && params[2]]); return { rows: [] }; } };
  await ws.markPlaces(db, [
    { kind: 'request', appId: 3, ref: 7, prev: { stage: 'reading', line: { code: 'queued', place: 1 } }, state: { stage: 'reading', line: null } },
    { kind: 'request', appId: 3, ref: 8, prev: { stage: 'checking' }, state: { stage: 'checking', line: { code: 'shots' } } },
    { kind: 'request', appId: 4, ref: 2, prev: { stage: 'going_live' }, state: { stage: 'live' } },
    { kind: 'change', appId: 3, ref: 50, prev: null, state: { stage: 'up_for_vote' } },
  ]);
  assert.deepEqual(marks, [[true, ['queued', 'held_builds', 'held_waiting']], [true, ['first_version_wait']]]);
  // The sweep reads the due rows and a few still moving, never every stopped row.
  const src = fs.readFileSync(path.join(ROOT, 'src/services/work-state.js'), 'utf8');
  assert.match(src, /standing \? 'dueAt'/);
  assert.match(src, /ws\.stage IN \('reading', 'planning', 'building', 'checking', 'up_for_vote', 'going_live'\)/);
});

// T2.8: one bad item is undone alone, and the bells of the rest still ring.
test('T2.8: a batch that throws is derived again item by item, each in a savepoint', async () => {
  const said = [];
  const db = {
    async query(sql, params) {
      said.push(sql.trim().split(/\s+/).slice(0, 3).join(' '));
      if (/SELECT it\.app_id/.test(sql) && Array.isArray(params?.[1]) && params[1].includes(13)) throw new Error('bad item');
      return { rows: [] };
    },
  };
  const out = await ws.refreshUnits(db, [{ appId: 1, issueNumber: 12 }, { appId: 1, issueNumber: 13 }]);
  assert.equal(out.failed.length, 1);
  assert.deepEqual(out.failed[0].item, { appId: 1, issueNumber: 13 });
  assert.ok(said.filter((s) => s === 'SAVEPOINT work_state_unit').length >= 3, 'the batch, then each item');
  assert.ok(said.includes('ROLLBACK TO SAVEPOINT'), 'the failed unit is undone alone');
});

test('T2.8: a mark that keeps failing goes to the back of the line, then is parked', async () => {
  const calls = [];
  const pool = {
    async connect() {
      return {
        release() {},
        async query(sql) {
          calls.push(sql.trim().split(/\s+/).slice(0, 3).join(' '));
          if (/^DELETE FROM work_state_dirty/.test(sql.trim())) return { rows: [{ app_id: 1, issue_number: 13, session_id: null }] };
          if (/SELECT it\.app_id/.test(sql)) throw new Error('bad item');
          return { rows: [] };
        },
      };
    },
  };
  const marked = () => calls.filter((c) => c.startsWith('SELECT work_state_mark($1,')).length;
  for (let i = 1; i < ws.DRAIN_TRIES; i++) {
    const out = await ws.drainDirty(pool);
    assert.deepEqual([out.taken, out.failed, out.parked], [1, 1, []]);
    assert.equal(marked(), i, 'put back at the end of the line');
  }
  const last = await ws.drainDirty(pool);
  assert.deepEqual(last.parked, ['r:1:13']);
  assert.equal(marked(), ws.DRAIN_TRIES - 1, 'parked: not marked again');
  assert.ok(calls.includes('COMMIT'), 'the rest of the pass commits');
});
