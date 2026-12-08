'use strict';

// Where a shots run's time went before its pictures were taken.
//
// A run's trace used to time only the agent's own turn (timingsMs.
// agentExploration): the run's copies (revision, the copies' queue of four,
// two images, two databases, two runtimes, fixtures and demo states) and its
// wait for the proposal's worker (another turn on it, up to the run's
// budget) were never recorded. In the week to 8 Dec 2026, failed runs whose
// agents took 27 s to 3.5 min had their declarations 72 s to 28 min before
// their pictures, and nothing said where the rest went. Pinned here:
//   - buildCopies reports how long each phase of building the copies took;
//   - the shots machine adds untilCopies, waitForAgent and agentTurn, and
//     the copies' phases, to the trace's timingsMs on every agent result;
//   - a failed run's diagnosis reads the three new timings.
//
// Run with: node --test tests/shots-phase-timings.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

const orchestrator = require('../src/services/shots-orchestrator');
const diagnosis = require('../src/services/shots-diagnosis');
const { phaseTimings } = require('../src/workflow/shots/machine.ts');

test('the copies\' stage clock times each reported phase until the next one, and ignores other progress', () => {
  let t = 1000;
  const clock = orchestrator.stageClock(() => t);
  clock.note({ stage: 'checkout_revisions' });
  t += 4000;
  clock.note({ stage: 'build_revisions' });
  t += 1000;
  clock.note({ phase: 'export', phases: [] }); // an image build's own progress: not a stage
  clock.note({ stage: 'build_revisions' }); // the same stage again does not restart it
  t += 60000;
  clock.note({ stage: 'clone_base' });
  t += 2500;
  clock.note({ stage: 'BAD STAGE' });
  clock.note({ stage: 'clone_head' });
  t += 2500;
  clock.note({ stage: 'clone_base' }); // a phase reached again adds to its time
  t += 500;
  assert.deepEqual(clock.finish(), {
    checkout_revisions: 4000, build_revisions: 61000, clone_base: 3000, clone_head: 2500,
  });
});

test('the stage clock keeps a bounded number of names', () => {
  let t = 0;
  const clock = orchestrator.stageClock(() => t);
  for (let i = 0; i < 60; i += 1) { clock.note({ stage: `s${i}` }); t += 1; }
  assert.equal(Object.keys(clock.finish()).length, 40);
});

const run = (over = {}) => ({
  id: 'a'.repeat(32), n: 1, head: 'b'.repeat(40), base: 'c'.repeat(40), trigger: 'preview-ready',
  startedAt: '2026-12-07T15:00:00.000Z', busy: 0, died: 0, dispatches: 1,
  copiesAt: '2026-12-07T15:03:30.000Z', agentStartedAt: '2026-12-07T15:20:00.000Z', agentWaitUntil: null,
  platformRetry: false, afterOnly: false, ...over,
});

test('a run\'s phases: until its copies served, its wait for the worker, and the agent\'s turns', () => {
  const now = new Date('2026-12-07T15:22:16.000Z');
  assert.deepEqual(phaseTimings(run({ copiesStagesMs: { build_revisions: 61000, deploy_pair: 40000 } }), now), {
    untilCopies: 210000,
    waitForAgent: 990000,
    agentTurn: 136000,
    sinceStart: 1336000,
    copiesStages: { build_revisions: 61000, deploy_pair: 40000 },
  });
});

test('a phase whose ends are not both known is left out, never guessed', () => {
  const now = new Date('2026-12-07T15:05:00.000Z');
  assert.deepEqual(phaseTimings(run({ copiesAt: null, agentStartedAt: null }), now), { sinceStart: 300000 });
  assert.deepEqual(phaseTimings(run({ startedAt: null, copiesAt: null, agentStartedAt: null }), now), {});
  assert.deepEqual(phaseTimings(run({ agentStartedAt: '2026-12-07T15:10:00.000Z' }), now), {
    untilCopies: 210000, waitForAgent: 390000, sinceStart: 300000,
  }, 'a clock that went backwards says nothing');
});

test('a failed run\'s diagnosis reads the new timings beside the agent\'s', () => {
  const read = diagnosis.fromRun({
    id: 'a'.repeat(32), state: 'failed', failure_code: 'shots_capture_incomplete',
    trace_summary: { timingsMs: {
      agentExploration: 136136, total: 136143, untilCopies: 210000, waitForAgent: 990000, agentTurn: 136500,
      sinceStart: 1336500, copiesStages: { build_revisions: 61000 },
    } },
  });
  assert.deepEqual(read.timingsMs, {
    agentExploration: 136136, total: 136143, untilCopies: 210000, waitForAgent: 990000, agentTurn: 136500,
    sinceStart: 1336500,
  });
});

// ── Through the machine's own transitions ──────────────────────────────

const { shots, WORK } = require('../src/workflow/shots/machine.ts');

const SHA = (c) => c.repeat(40);
const machine = shots({ execute: true, agentBudgetMs: 480000, runBudgetMs: 1440000 });
const facts = () => ({ session: { id: 42, appId: 10, appSlug: 'usernode-2d5619', status: 'promoted', source: null, head: SHA('a'),
  pins: { imported: null, reviewed: SHA('a'), handoff: null }, readyHeads: [SHA('a')], agentBusy: false,
  slot: { state: null, runId: null, detail: null, run: null }, temporaryWorker: false } });
const state = (name, over = {}) => ({ name, data: {
  sessionId: 42, appId: 10, appSlug: 'usernode-2d5619', declared: { intent: { version: 1 }, required: true },
  head: SHA('a'), run: { ...run({ id: 'run-1', head: SHA('a'), base: SHA('0') }), ...over }, last: null, n: 1, cleaning: [],
} });
const workDone = (kind, workKey, result) => ({ id: 7, type: 'WorkSucceeded',
  payload: { sessionId: 42, kind, workKey, result }, source: { kind: 'service', workId: 'w1' } });
const apply = (s, e, at) => machine.entryFor(s.name, e.type).to(s, e, facts(), { now: new Date(at), key: 'session:42' });

test('the copies\' phases ride on the run from its copies to its agent\'s result', () => {
  const copies = apply(state('building_copies', { copiesAt: null, agentStartedAt: null, dispatches: 0 }),
    workDone(WORK.copies, 'copies:1', { fixtureFingerprint: 'f', baseImageDigest: 'b', headImageDigest: 'h',
      copiesStagesMs: { build_revisions: 61000 } }), '2026-12-07T15:03:30.000Z');
  assert.equal(copies.next.name, 'taking_shots');
  assert.deepEqual(copies.next.data.run.copiesStagesMs, { build_revisions: 61000 });
  assert.equal(copies.next.data.run.copiesAt, '2026-12-07T15:03:30.000Z');
});

test('a published run\'s trace says how long its copies, its wait and its agent took', () => {
  const s = state('taking_shots', { copiesStagesMs: { deploy_pair: 40000 } });
  const out = apply(s, workDone(WORK.agent, 'agent:1:1', {
    agent: { outcome: 'completed' }, passed: true, verdict: { stories: [] }, manifestHash: 'm', slots: [],
    trace: { timingsMs: { agentExploration: 130000, total: 130010 } },
  }), '2026-12-07T15:22:16.000Z');
  assert.equal(out.next.name, 'publishing');
  const moved = out.writes.find((w) => w.type === 'runMoved');
  assert.deepEqual(moved.patch.traceSummary.timingsMs, {
    agentExploration: 130000, total: 130010,
    untilCopies: 210000, waitForAgent: 990000, agentTurn: 136000, sinceStart: 1336000, copiesStages: { deploy_pair: 40000 },
  });
});

test('a failed run\'s trace says the same', () => {
  const out = apply(state('taking_shots'), workDone(WORK.agent, 'agent:1:1', {
    agent: { outcome: 'completed' }, passed: false, skippedAny: true, incompleteReason: 'nothing reachable',
    verdict: { stories: [] }, trace: { timingsMs: { agentExploration: 130000 } },
  }), '2026-12-07T15:22:16.000Z');
  assert.equal(out.next.name, 'failed');
  const moved = out.writes.find((w) => w.type === 'runMoved');
  assert.equal(moved.patch.failureCode, 'shots_capture_incomplete');
  assert.equal(moved.patch.traceSummary.timingsMs.waitForAgent, 990000);
  assert.equal(moved.patch.traceSummary.timingsMs.agentExploration, 130000);
});

test('copies that failed, or a run past its deadline, still say how long the run took and where', () => {
  const copies = apply(state('building_copies', { copiesAt: null, agentStartedAt: null, dispatches: 0 }),
    workDone(WORK.copies, 'copies:1', { failed: { code: 'shots_copies_failed', message: 'clone timed out', fault: 'database' } }),
    '2026-12-07T15:12:00.000Z');
  assert.equal(copies.next.name, 'failed');
  const moved = copies.writes.find((w) => w.type === 'runMoved');
  assert.deepEqual(moved.patch.traceSummary.timingsMs, { sinceStart: 720000 });
  assert.equal(moved.patch.traceSummary.failure.code, 'shots_copies_failed');
});
