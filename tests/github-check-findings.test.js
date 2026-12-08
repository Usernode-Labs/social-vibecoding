// What GitHub's failed required checks found, from the read to the bot.
//
// On 8 Dec 2026 request 7420's approved change could not merge: GitHub's
// required "Build and scan" checks failed on a vulnerable tar, and nothing on
// Homeroom said so. Its card said only that GitHub's checks failed, and the
// reason was in GitHub's Actions logs. What this pins:
//   - services/github-check-findings.js reads each failed required check's
//     own failure annotations, less the runner's "exit code" line and a
//     gate's sum of the others, and answers [] whenever it cannot read;
//   - the proposal machine keeps them with the hold, names the first in the
//     stuck line, and hands the bot's change back to the bot once per head;
//   - services/integration.js serves them only for the head the row claims;
//   - the Merging card lists them, and says which checks the merge waits on;
//   - the bot's fix rule (rules/bot-readiness.ts checksDue) makes them a fix
//     round, which its prompt says are GitHub's, never the platform's flake.
//
// Run with: node --test tests/github-check-findings.test.js

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const github = require('../src/services/github');
const githubPause = require('../src/services/github-pause');
const findings = require('../src/services/github-check-findings');
const { renderComponent } = require('./lib/render-tsx');
const { message, englishPlatformI18n } = require('./lib/platform-i18n');

const REPO = 'https://github.com/Usernode-Labs/social-vibecoding';
const SHA = (c) => c.repeat(40);
const TAR = 'Node.js: tar@7.5.24: CVE-2026-140241 (fix 8.0.0)';
const GATE_SUM = 'Lockfiles: failure; images: failure; regressions: success; PostgreSQL: success';

// ── The read ───────────────────────────────────────────────────────────

function reset() {
  githubPause._resetForTests();
  github._setOctokitFactoryForTests(null);
  github._setAppForTests(null);
}

function stub({ required, runs, annotations = {}, steps = {}, fail = null }) {
  const calls = { annotations: 0, jobs: 0 };
  github._setAppForTests({});
  github._setOctokitFactoryForTests(() => ({
    rest: {
      repos: {
        getBranch: async () => {
          if (fail === 'branch') throw Object.assign(new Error('403'), { status: 403 });
          return { data: { protection: { required_status_checks: { checks: required.map((context) => ({ context })) } } } };
        },
      },
      checks: {
        listForRef: async () => ({ data: { check_runs: runs } }),
        listAnnotations: async ({ check_run_id: id }) => {
          calls.annotations += 1;
          return { data: annotations[id] || [] };
        },
      },
      actions: {
        getJobForWorkflowRun: async ({ job_id: id }) => {
          calls.jobs += 1;
          return { data: { steps: steps[id] || [] } };
        },
      },
    },
  }));
  return calls;
}

const run = (id, name, conclusion, over = {}) => ({
  id, name, status: 'completed', conclusion,
  html_url: `https://github.com/Usernode-Labs/social-vibecoding/actions/runs/1/job/${id}`,
  details_url: `https://github.com/Usernode-Labs/social-vibecoding/actions/runs/1/job/${id}`, ...over,
});

test('each failed required check with its own findings, in branch protection\'s order', async () => {
  reset();
  const calls = stub({
    required: ['Audit all three lockfiles', 'Build and scan platform', 'Security merge gate'],
    runs: [
      run(3, 'Security merge gate', 'failure'),
      run(2, 'Build and scan platform', 'failure'),
      run(1, 'Audit all three lockfiles', 'success'),
      run(9, 'Some check nobody requires', 'failure'),
    ],
    annotations: {
      2: [
        { annotation_level: 'warning', message: 'Already shipped: something' },
        { annotation_level: 'failure', message: TAR },
        { annotation_level: 'failure', message: TAR },
        { annotation_level: 'failure', message: 'Process completed with exit code 1.' },
      ],
      3: [{ annotation_level: 'failure', message: GATE_SUM }],
    },
    steps: { 3: [{ name: 'Set up job', conclusion: 'success' }, { name: 'Decide', conclusion: 'failure' }] },
  });
  const out = await findings.readFindings({ repoUrl: REPO, headSha: SHA('a') });
  assert.deepEqual(out.map((c) => c.name), ['Build and scan platform', 'Security merge gate'],
    'only the required checks that failed; a passing one and one nobody requires are left out');
  assert.deepEqual(out[0].findings, [TAR], 'a failure, once; never a warning or the runner\'s exit code');
  assert.equal(out[0].step, null);
  assert.match(out[0].url, /^https:\/\/github\.com\//);
  assert.deepEqual(out[1].findings, [], 'the gate\'s sum of the others repeats them');
  assert.equal(out[1].step, 'Decide', 'a check with no finding names the step it stopped at');
  assert.equal(calls.jobs, 1, 'the step is read only for a check that said nothing');
});

test('many findings are capped, and a long one is clipped', async () => {
  reset();
  stub({
    required: ['Build and scan worker'],
    runs: [run(5, 'Build and scan worker', 'failure')],
    annotations: { 5: ['a', 'b', 'c', 'd', 'e'].map((x) => ({ annotation_level: 'failure', message: `${x}: ${'x'.repeat(400)}` })) },
  });
  const [check] = await findings.readFindings({ repoUrl: REPO, headSha: SHA('a') });
  assert.equal(check.findings.length, findings.MAX_FINDINGS);
  assert.equal(check.more, 5 - findings.MAX_FINDINGS);
  assert.ok(check.findings.every((t) => t.length <= 240));
});

test('anything that stops the read answers [], never throws', async () => {
  reset();
  stub({ required: ['x'], runs: [run(1, 'x', 'failure')], fail: 'branch' });
  assert.deepEqual(await findings.readFindings({ repoUrl: REPO, headSha: SHA('a') }), []);
  assert.deepEqual(await findings.readFindings({ repoUrl: REPO, headSha: 'abc' }), []);
  assert.deepEqual(await findings.readFindings({ repoUrl: { host: 'git_host', owner: 'apps', repo: 'shop' }, headSha: SHA('a') }), []);
  reset();
  assert.deepEqual(await findings.readFindings({ repoUrl: REPO, headSha: SHA('a') }), [], 'GitHub not enabled');
});

test('the merge attempt reads them only when GitHub said its required checks failed', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'src/workflow/proposal/services.ts'), 'utf8');
  assert.match(src, /out\?\.outcome === 'refused' && out\.githubChecks === 'failing'/);
  assert.match(src, /legacy\('services\/github-check-findings'\)\.readFindings/);
});

// ── The proposal machine ───────────────────────────────────────────────

const NOW = new Date('2026-12-08T17:40:00Z');
const FOUND = [{ name: 'Build and scan platform', url: null, findings: [TAR], more: 0, step: null }];

function machine() {
  const { proposal } = require('../src/workflow/proposal/machine.ts');
  return proposal({ idleMs: 0, exemptFixtures: false, reviewCheckMs: 60 * 60 * 1000, staleNotifyMs: 0, staleGraceMs: 0 });
}

function rowWith(over = {}) {
  return {
    id: 13183, appId: 10, appSlug: 'usernode-2d5619', selfHosted: true, repo: { owner: 'Usernode-Labs', repo: 'social-vibecoding' },
    userId: 3, ownerName: 'homeroom_bot', ownerSynthetic: true, status: 'merging', imported: false, headless: false,
    prNumber: 7420, prTitle: 'Raise tar', branch: 'dev/homeroom_bot-7420',
    head: SHA('7'), reviewedHead: SHA('7'), importedHead: null, epoch: 4, promotedAt: '2026-12-08T16:33:26Z',
    createdAt: '2026-12-08T16:20:00Z', staleNotifiedAt: null, lastActivityAt: '2026-12-08T16:40:00Z', linkedIssues: [7420],
    agentSessionId: null, explicitApproval: false, explicitReason: null, mergeAttemptAt: null, shots: false, fixture: false,
    activeTurn: false, workedOn: false, moving: false, shotsRunning: false, buildHold: false, pendingSecret: false,
    checkState: 'passing', checksCommitSha: SHA('7'), bootFailureSyncHead: null, fixedCheckSyncHead: null, fixedCheckSyncKeys: [],
    integrationHead: SHA('7'), integrationMain: SHA('4'), integrationBehindBy: 0, integrationResolvedEpoch: null, forkHead: false,
    baseRef: null, waitsFor: null, ...over,
  };
}

function merging(data = {}) {
  return {
    name: 'merging',
    data: {
      sessionId: 13183, appId: 10, imported: false, slot: 'none', promoting: null, answer: null, reason: null,
      claim: { n: 3, at: '2026-12-08T17:39:13Z' }, pr: { running: null, next: [] }, doomed: [], n: 3,
      attempt: { n: 3, queueN: 9, stage: 'merge', head: SHA('7'), epoch: 4, force: false, forcedBy: null, tally: null },
      ...data,
    },
  };
}

function refusedBy(m, s, result) {
  const { WORK } = require('../src/workflow/proposal/machine.ts');
  const event = { id: 1, type: 'WorkSucceeded', source: { kind: 'service', workId: 'w1' },
    payload: { sessionId: 13183, kind: WORK.attempt, workKey: 'attempt:3', result: { outcome: 'refused', kind: 'blocked', ...result } } };
  const facts = { row: rowWith(), caps: null, gate: null, interestAt: null, mergesPaused: false, electorate: null, waiting: [] };
  return m.entryFor(s.name, 'WorkSucceeded').to(s, event, facts, { now: NOW, key: 'session:13183' });
}

const botEvents = (out) => (out.writes || []).filter((w) => w.type === 'botChange').map((w) => w.event);

test('the hold keeps what they found, and the bot\'s change is handed back once per head', () => {
  const m = machine();
  const first = refusedBy(m, merging(), { githubChecks: 'failing', githubFindings: FOUND });
  assert.deepEqual(first.next.data.refused.findings, FOUND);
  assert.equal(first.next.data.refused.botTold, true);
  assert.deepEqual(botEvents(first), ['GithubChecksFailed']);

  const again = refusedBy(m, merging({ refused: first.next.data.refused }), { githubChecks: 'failing', githubFindings: [] });
  assert.deepEqual(again.next.data.refused.findings, FOUND, 'a read that failed keeps what this head\'s earlier one found');
  assert.deepEqual(botEvents(again), [], 'told once per head');

  const unread = refusedBy(m, merging(), { githubChecks: 'failing', githubFindings: [] });
  assert.deepEqual(botEvents(unread), [], 'nothing read: nothing to fix from');
  const running = refusedBy(m, merging(), { githubChecks: 'pending' });
  assert.equal(running.next.data.refused.findings, undefined);
});

test('the stuck line and the bot\'s hand-off name the first finding', () => {
  const { MAX_HELD_TRIES, findingsLine } = require('../src/workflow/proposal/machine.ts');
  assert.equal(findingsLine(FOUND), `Build and scan platform: ${TAR}`);
  assert.equal(findingsLine([{ name: 'Gate', findings: [], step: 'Decide' }]), 'Gate: failed at "Decide"');
  assert.equal(findingsLine([]), null);
  const m = machine();
  const s = merging({ refused: { head: SHA('7'), main: SHA('4'), kind: 'blocked', checks: 'failing', retryAt: '2026-12-08T17:35:00Z',
    since: '2026-12-08T16:40:00Z', tries: MAX_HELD_TRIES - 1, findings: FOUND, botTold: true } });
  const stuck = refusedBy(m, s, { githubChecks: 'failing', githubFindings: FOUND });
  const told = (stuck.writes || []).find((w) => w.type === 'line' && /could not go live/.test(w.content));
  assert.ok(told.content.includes(`keep failing (Build and scan platform: ${TAR})`));
  const hand = (stuck.writes || []).find((w) => w.type === 'botChange' && w.event === 'MergeStuck');
  assert.ok(hand.payload.why.includes(TAR));
});

// ── The page read ──────────────────────────────────────────────────────

test('the change\'s read serves them only with a failing hold, for the head it claims', () => {
  const { readIntegration, HELD_FINDINGS_SQL } = require('../src/services/integration');
  assert.match(HELD_FINDINGS_SQL, /'refused'->'findings'/);
  const row = (over) => ({
    reviewed_head_sha: SHA('7'), integration_block_reasons: ['github_checks_failing'],
    merge_held_findings: { head: SHA('7'), checks: [{ ...FOUND[0], url: 'javascript:alert(1)' }] }, ...over,
  });
  const served = readIntegration(row()).githubFindings;
  assert.equal(served.length, 1);
  assert.deepEqual(served[0].findings, [TAR]);
  assert.equal(served[0].url, null, 'only a link to GitHub');
  assert.deepEqual(readIntegration(row({ reviewed_head_sha: SHA('8') })).githubFindings, [], 'an older head\'s record says nothing');
  assert.deepEqual(readIntegration(row({ integration_block_reasons: ['github_checks'] })).githubFindings, []);
  assert.equal(readIntegration(row({ integration_block_reasons: ['github_checks', 'github_stuck'] })).githubFindings.length, 1);
  for (const p of ['src/routes/votes.js', 'src/routes/sessions.js']) {
    assert.match(require('node:fs').readFileSync(require('node:path').join(__dirname, '..', p), 'utf8'),
      /HELD_FINDINGS_SQL\} AS merge_held_findings/, p);
  }
});

// ── The Merging card ───────────────────────────────────────────────────

function appView() {
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');
  const root = path.join(__dirname, '..');
  const c = {
    console, App: { user: { id: 42, username: 'maya' }, currentApp: 'usernode-2d5619', currentTab: 'dev' },
    relTime: () => 'just now',
    document: { getElementById: () => null, querySelector: () => null, addEventListener() {} },
    localStorage: { getItem: () => null }, addEventListener() {},
    setTimeout, clearTimeout, setInterval, clearInterval,
    location: { search: '', hash: '' }, URLSearchParams,
    PlatformI18n: englishPlatformI18n(),
  };
  c.window = c;
  vm.createContext(c);
  for (const p of ['public/js/merge-status.js', 'public/js/app-view.js']) vm.runInContext(fs.readFileSync(path.join(root, p), 'utf8'), c);
  vm.runInContext('globalThis.av = AppView', c);
  return c.av;
}

const SERVED = [{ name: 'Build and scan platform', url: 'https://github.com/o/r/actions/runs/1/job/2', findings: [TAR], more: 2, step: null },
  { name: 'Security merge gate', url: null, findings: [], more: 0, step: 'Decide' }];

test('the failing and stuck cards carry the findings; the waiting card names the checks it waits on', () => {
  const av = appView();
  const failing = av._changeMergeView({ status: 'promoted', integration: { blockReasons: ['github_checks_failing'], githubFindings: SERVED } });
  assert.equal(failing.checks.length, 2);
  const stuck = av._changeMergeView({ status: 'promoted', integration: { blockReasons: ['github_checks_failing', 'github_stuck'], githubFindings: SERVED } });
  assert.equal(stuck.hold, 'stuck');
  assert.equal(stuck.checks.length, 2);
  const waiting = av._changeMergeView({ status: 'promoted', integration: { blockReasons: ['github_checks'],
    githubChecks: { done: 1, total: 2, required: ['Audit all three lockfiles', 'Security merge gate'] } } });
  assert.equal(waiting.note[waiting.note.length - 1],
    message('changes:page.merge.note.waitsOn', { checks: 'Audit all three lockfiles, Security merge gate' }));
});

test('the card lists each failed check, its findings, how many more, and where one stopped', () => {
  const html = renderComponent('frontend/src/features/dev-board/topic/change-head.tsx', 'MergeCard', {
    g: {
      name: 'Merging', figure: 'GitHub\'s checks failed', tone: 'bad', done: false, hold: 'failing',
      segments: [{ weight: 1, pct: 100, state: 'bad' }], label: 'x', note: [], checks: SERVED,
    },
    id: 7,
  }).replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');
  assert.match(html, /data-change-github-found=""/);
  assert.ok(html.includes(message('project:topic.change.gate.merge.foundHead')));
  assert.match(html, /href="https:\/\/github\.com\/o\/r\/actions\/runs\/1\/job\/2"[^>]*>Build and scan platform</);
  assert.ok(html.includes(`<code>${TAR}</code>`));
  assert.ok(html.includes(message('project:topic.change.gate.merge.foundMore_other', { count: 2 })));
  assert.ok(html.includes(message('project:topic.change.gate.merge.foundStep', { step: 'Decide' })));
});

// ── The bot's fix round ────────────────────────────────────────────────

test('a failing GitHub hold with findings on the head is a fix round, said as GitHub\'s', () => {
  const { checksDue, githubFailing } = require('../src/workflow/rules/bot-readiness.ts');
  const row = (over = {}) => ({
    reviewed_head_sha: SHA('7'), checks_commit_sha: SHA('7'), check_state: 'passing', test_results: [{ name: 'a', status: 'pass' }],
    integration_block_reasons: ['github_checks_failing'], github_findings: { head: SHA('7'), checks: SERVED }, ...over,
  });
  const due = checksDue(row());
  assert.equal(due.head, SHA('7'));
  assert.deepEqual(due.failing.map((f) => f.name), ['Build and scan platform', 'Security merge gate']);
  assert.ok(due.failing.every((f) => f.github));
  assert.match(due.failing[0].reason, /CVE-2026-140241/);
  assert.match(due.failing[1].reason, /"Decide"/);
  assert.equal(checksDue(row({ looked: true })), null, 'a round already looked at this head');
  assert.equal(checksDue(row({ integration_block_reasons: ['github_checks'] })), null, 'still running is no failure');
  assert.equal(checksDue(row({ github_findings: { head: SHA('8'), checks: SERVED } })), null, 'an older head\'s findings');
  assert.deepEqual(githubFailing(row({ integration_block_reasons: ['github_checks', 'github_stuck'] }), SHA('7')).length, 2);

  const followup = require('../src/services/homeroom-bot-followup');
  assert.equal(followup.checksLookLikeInfra({ failing: due.failing, total: 1 }), false, 'never the platform\'s flake');
  const prompt = followup.checksFixPrompt({ seed: 'seed', failing: due.failing, total: due.total });
  assert.match(prompt, /Homeroom asked GitHub to merge it, but 2 of GitHub's required checks failed/);
  assert.ok(prompt.includes(TAR));
  assert.doesNotMatch(prompt, /The platform ran the app's automated checks/, 'not said as Homeroom\'s own checks');
});

test('the bot\'s change machine looks again when told, and both reads select the findings', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
  assert.match(read('src/workflow/bot-change/machine.ts'), /GithubChecksFailed: \{ to: look \}/);
  assert.match(read('src/workflow/bot-change/machine.ts'), /GithubChecksFailed: fromMachine\('proposal'\)/);
  assert.match(read('src/workflow/bot-change/facts.ts'), /cs\.integration_block_reasons,[\s\S]*AS github_findings/);
  assert.match(read('src/services/homeroom-bot.js'), /HELD_FINDINGS_SQL\} AS github_findings/);
});
