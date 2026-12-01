'use strict';

// The "Where it stands" ledger, for a proposal that cannot merge.
//
// It used to render one row per SUBSYSTEM — mergeability, checks, behind
// main, votes — each built by a builder that could not see the others. On
// #1496 that produced six sentences about one situation, two of which named
// different actors: "Syncing automatically, then it retries the merge" sat
// three lines under "It cannot merge until somebody reconciles them". Both
// were true. Neither knew the other was on the page.
//
// _topicLedgerPath rewrites those rows as one ordered path: sync, then
// checks, then the vote. These tests pin the four things that fixed, and
// the one thing that must not change: the row keys, which are the rows'
// data-note and what dapp.json's declared checks select on.
//
// Run with: node --test tests/topic-ledger-path.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { legacyFile, legacySource } = require('./lib/legacy-script');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

function makeAppView() {
  const sandbox = {
    console, relTime: () => 'just now',
    App: { user: { id: 1 }, currentTab: 'dev', currentSubTab: 'topic' },
    Kudos: { renderButton: () => '' }, DOMPurify: { sanitize: (s) => s },
    document: {
      getElementById: () => null, querySelector: () => ({ innerHTML: '' }),
      querySelectorAll: () => ({ forEach: () => {} }), addEventListener: () => {},
      createElement: () => ({ style: {}, classList: { add() {}, remove() {} } }),
      body: { appendChild() {} }, hidden: false,
    },
    fetch: async () => ({ ok: true, json: async () => ({}) }), alert() {},
    setTimeout, clearTimeout, setInterval, clearInterval, addEventListener() {},
    localStorage: { getItem: () => null, setItem() {} },
    location: { search: '', hash: '' }, URLSearchParams,
  };
  sandbox.window = sandbox; sandbox.globalThis = sandbox;
  sandbox.PlatformI18n = require('./lib/platform-i18n').englishPlatformI18n();
  vm.createContext(sandbox);
  legacyFile('public/js/merge-status.js', '\n', legacySource('public/js/app-view.js'), '\n;globalThis.__AppView = AppView;').runInContext(sandbox);
  const AppView = sandbox.__AppView;
  AppView._proposalsCtx = { majority: 1, activeUsers: 5, locked: false };
  AppView.appData = { slug: 'app' };
  return AppView;
}
const plain = (o) => JSON.parse(JSON.stringify(o));
const rowsOf = (AppView, pr) => plain(AppView._proposalDetailsView(pr).ledger);
const find = (rows, key) => rows.find((r) => r.key === key);

// #1496, near enough: conflicting with main, 118 commits behind, one stale
// failing check, one no vote.
const CONFLICTED = {
  id: 1496, status: 'promoted', username: 'Sumarno', source: 'native',
  branch_name: 'dev/Sumarno-1788274912205',
  check_state: 'failing', yes_count: 0, no_count: 1, votes_required: 1,
  test_results: [{ name: 'Repo unit suite (npm test) passes', status: 'fail', path: 'package.json' }],
  freshness: {
    mergeability: 'conflict', behindBy: 118, checkedAt: '2026-09-07T09:00:00Z',
    mergeabilityFiles: ['dapp.json', 'src/services/visuals.js', 'capture/capture.js'],
    mergeabilityFilesComplete: true,
  },
};

// The same proposal after the conflict lane tried to resolve it and could
// not (services/merge-queue.js records 'unresolvable'): the one conflict
// that IS the author's to sync.
const GAVE_UP = { ...CONFLICTED, integration: { blockReasons: ['unresolvable'] } };

test('a conflicted proposal reads as one ordered path, not four verdicts', () => {
  const AppView = makeAppView();
  const rows = rowsOf(AppView, GAVE_UP);

  // Sync, checks, vote — numbered, in that order, and nothing else numbered.
  const steps = rows.filter((r) => r.step).map((r) => [r.step, r.key, r.label]);
  assert.deepEqual(steps, [
    [1, 'mergeability', 'Sync with main'],
    [2, 'checks', 'Checks'],
    [3, 'votes', 'Votes'],
  ], 'the path is sync, then checks, then the vote');

  // Behind-main is folded into the sync step rather than contradicting it.
  assert.equal(find(rows, 'behind'), undefined, 'no second row telling the reader to wait');
  const sync = find(rows, 'mergeability');
  assert.match(sync.text.join(''), /Main has moved 118 commits ahead/, 'the commit count survives the fold');
  assert.match(sync.text.join(''), /automatic sync cannot finish this one/);
  assert.equal(sync.sub, 'Sumarno, now', 'the step names who acts and when');
  assert.equal(sync.tone, 'bad');

  // The remedy still names the person and the exact action.
  const footText = sync.foot.filter(Array.isArray)
    .map((f) => f.map((x) => (typeof x === 'string' ? x : x.b)).join('')).join(' ');
  assert.match(footText, /Sync with main/);
  assert.match(footText, /Sumarno/);
});

test('a conflict the lane owns is an automatic step, not the author’s (#2247)', () => {
  // Who resolves a conflict is the conflict lane's decision, and the card's
  // tag has read it off _conflictRemedy since #2221/#2222. The ledger's sync
  // step kept its own answer — every conflict was "so the automatic sync
  // cannot finish this one", in red, under the author's name — and on #2247
  // said so over a proposal the platform resolved by itself ten minutes
  // later. Same source now, so the two cannot disagree.
  const AppView = makeAppView();
  const sync = find(rowsOf(AppView, CONFLICTED), 'mergeability');
  assert.equal(sync.step, 1, 'still the first step of the path');
  assert.match(sync.text.join(''), /Main has moved 118 commits ahead, and 3 files changed on both sides/,
    'the size of the job is still said');
  assert.doesNotMatch(sync.text.join(''), /cannot finish this one/);
  assert.match(sync.text.join(''), /Homeroom resolves it automatically, then tries the merge again/);
  assert.deepEqual(sync.text[0], { b: 'Syncing.', tone: 'warn' }, 'the sentence leads with its state');
  assert.equal(sync.sub, null, 'nobody is being asked to do anything, so nobody is named under the label');
  assert.equal(sync.tone, 'warn', 'a job the platform owns is not drawn as an emergency');
  const footText = sync.foot.filter(Array.isArray)
    .map((f) => f.map((x) => (typeof x === 'string' ? x : x.b)).join('')).join(' ');
  assert.match(footText, /can also bring it up to date sooner/, 'the author is told how to hurry it, not that they must');
  // QA 2026-09-24: the foot is what a PERSON can do. The sentence above has
  // already said what the platform does, and the remedy's own lead used to
  // say it again right under it ("... then tries the merge again. The
  // platform resolves it automatically.").
  assert.doesNotMatch(footText, /resolves it automatically/, 'the platform\u2019s part is said once, in the sentence');
  assert.equal(find(rowsOf(AppView, CONFLICTED), 'behind'), undefined,
    'behind-main still folds into the sync step whoever does the sync');

  // While the lane is on it, the step says so in the present tense.
  const working = find(rowsOf(AppView, { ...CONFLICTED, integration: { blockReasons: ['integrating'] } }), 'mergeability');
  assert.match(working.text.join(''), /Homeroom is resolving it now, then it tries the merge again/);
  assert.equal(working.sub, null);
  const workingFoot = working.foot.filter(Array.isArray).map((f) => f.join('')).join(' ');
  assert.equal(workingFoot, 'Nobody needs to do anything.', 'and the foot does not say "resolving it now" twice');

  // A conflict the lane resolves once the vote passes says so in the sentence.
  const later = find(rowsOf(AppView, { ...CONFLICTED, integration: { blockReasons: ['awaiting_approval'] } }), 'mergeability');
  assert.equal(later.sub, null);
  assert.match(later.text.join(''), /once the group approves, then tries the merge again/);
  const laterFoot = later.foot.filter(Array.isArray)
    .map((f) => f.map((x) => (typeof x === 'string' ? x : x.b)).join('')).join(' ');
  assert.doesNotMatch(laterFoot, /once the vote passes/, 'nor the vote condition twice');
  assert.match(laterFoot, /can bring it up to date sooner/);

  // The remedy keeps its whole sentence for every other reader: the conflict
  // box and the pill's detail still open with what the platform does.
  const remedy = AppView._conflictRemedy(CONFLICTED, 'predicted');
  assert.match(remedy.text, /^The platform resolves it automatically\. /);
  assert.equal(remedy.parts[0], 'The platform resolves it automatically. ');
  assert.deepEqual(remedy.parts.slice(1), remedy.followUp);
});

test('the sync step says how many files overlap and does not list them', () => {
  // Both-sides-changed is an UPPER BOUND on the conflict, not the conflict:
  // two edits at opposite ends of one file land in it and merge cleanly. The
  // list was the bulkiest thing on the panel and it changed nothing about
  // the one move available, which is to run the sync and let git name the
  // real overlaps. The count stays, in the sentence, where it says how big
  // the job is without claiming to say which files it is.
  const AppView = makeAppView();
  const sync = find(rowsOf(AppView, CONFLICTED), 'mergeability');
  assert.match(sync.text.join(''), /3 files changed on both sides/);
  assert.equal(sync.foot.filter((f) => !Array.isArray(f)).length, 0, 'no file list on the step');
  const flat = JSON.stringify(sync);
  assert.doesNotMatch(flat, /src\/services\/visuals\.js/, 'and no path smuggled into a line');
});

test('a box that leads with its list still renders the list first', () => {
  // The ordering fix this change carries, tested where it is still visible.
  // The platform-variables box puts its keys FIRST and its two explanatory
  // lines after — "the keys lead, they are what a reader has to act on".
  // Bucketing lines into `foot` and lists into `list` sent the keys to the
  // bottom of the row, under both explanations, silently.
  const AppView = makeAppView();
  const rows = rowsOf(AppView, {
    ...CONFLICTED,
    check_state: 'passing', test_results: [],
    freshness: { mergeability: 'clean', behindBy: 0, mergeabilityFiles: [] },
    platform_env_state: 'failing',
    platform_env_detail: { added: [], missing: [{ key: 'SMTP_URL', description: 'Outbound mail' }] },
  });
  const env = find(rows, 'env');
  assert.ok(env, 'the platform-variables row renders');
  const first = env.foot[0];
  assert.ok(first && !Array.isArray(first) && Array.isArray(first.list),
    'the keys are the first thing under the heading, not the last');
  assert.equal(first.list[0].code, 'SMTP_URL');
  assert.ok(Array.isArray(env.foot[1]), 'and the explanations follow them');
});

test('a verdict measured against a base main has left behind is not reported as live', () => {
  const AppView = makeAppView();
  const checks = find(rowsOf(AppView, CONFLICTED), 'checks');
  assert.equal(checks.sub, null, 'no "automatic, after 1": the numbered box says when, and this fixture has no run stamp');
  assert.deepEqual(checks.text[0], { b: 'Waiting.', tone: 'mute' });
  assert.equal(checks.tone, 'mute', 'it is not the blocker while step 1 stands');
  // Whoever resolves the conflict pushes a new head, and that head gets its
  // own run: the verdict on this one is stale either way.
  assert.equal(find(rowsOf(AppView, GAVE_UP), 'checks').tone, 'mute');
  assert.doesNotMatch(checks.text.join(''), /Merge is blocked until they pass/,
    'the present tense described code that would no longer merge');
  assert.match(checks.text.join(''), /once the branch is up to date/);
  assert.ok(checks.fails && checks.fails.length, 'the failing check is still named');
  const foot = (checks.foot || []).filter(Array.isArray).map((f) => f.join('')).join(' ');
  assert.doesNotMatch(foot, /Pushing a fix/,
    'an instruction under "nothing to do here" is the contradiction this pass exists to remove');
});

test('a proposal that is only behind main says the platform is doing it', () => {
  const AppView = makeAppView();
  const rows = rowsOf(AppView, {
    ...CONFLICTED,
    freshness: { mergeability: 'clean', behindBy: 3, mergeabilityFiles: [] },
  });
  const sync = find(rows, 'behind');
  assert.ok(sync, 'the behind row is the sync step when nothing conflicts');
  assert.equal(sync.step, 1);
  assert.equal(sync.sub, null, 'nobody is being asked to do anything, so nobody is named');
  assert.deepEqual(sync.text, [{ b: 'Syncing.', tone: 'warn' }, ' Main has moved 3 commits ahead; Homeroom is bringing this proposal up to date automatically.'],
    'what the reader needs, with the commit count: the change page draws no chip to carry it');
});

// #2588: the provenance notes are off the ledger, and the x/y figure the
// steps sheet draws is unchanged by their going.
//
// They were never steps — `_topicLedgerPath` numbers the sync, the checks
// and the vote, and nothing else — so an imported, connector-built proposal
// has exactly the path a native one has. This is the assertion that keeps
// the count honest: the two rows leave, the figure does not move.
test('an imported, agent-built proposal has the same path as any other', () => {
  const AppView = makeAppView();
  const IMPORTED = {
    ...GAVE_UP,
    source: 'imported', imported_pr_author: 'octo', external_agent: 'claude-code',
  };
  const d = AppView._proposalDetailsView(IMPORTED);
  assert.equal(d.pathSteps, 3, 'the same three steps a native proposal has');
  assert.equal(d.pathLeft, 3);
  assert.deepEqual(plain(d.ledger.filter((r) => r.step).map((r) => r.key)),
    ['mergeability', 'checks', 'votes']);
  const keys = plain(d.ledger).map((r) => r.key);
  assert.ok(!keys.includes('imported') && !keys.includes('agent'),
    'and no provenance row padding the list under them');
});

test('with nothing to sync the ledger is left exactly as it was', () => {
  // The path only earns its numbering when a sync step orders the others.
  // "Checks, step 1 of 1" would say less than "Checks".
  const AppView = makeAppView();
  const rows = rowsOf(AppView, {
    ...CONFLICTED,
    freshness: { mergeability: 'clean', behindBy: 0, mergeabilityFiles: [] },
  });
  assert.deepEqual(rows.filter((r) => r.step), [], 'no steps');
  assert.equal(find(rows, 'checks').label, 'Checks');
});

test('the path is drawn as a checklist, and a cleared step is ticked', () => {
  // Numbering says the steps are ORDERED. A box per step says they are a
  // GATE, and it only earns the shape because the boxes have two states:
  // checks that passed and a vote that reached the threshold are cleared
  // while the sync is still outstanding.
  const AppView = makeAppView();
  const blocked = AppView._proposalDetailsView(CONFLICTED);
  assert.equal(blocked.pathSteps, 3);
  assert.equal(blocked.pathLeft, 3, 'nothing is cleared yet');
  assert.deepEqual(plain(blocked.ledger.filter((r) => r.step).map((r) => !!r.stepDone)),
    [false, false, false]);

  const nearlyThere = AppView._proposalDetailsView({
    ...CONFLICTED,
    check_state: 'passing',
    test_results: [{ name: 'Repo unit suite (npm test) passes', status: 'pass' }],
    yes_count: 2, no_count: 0, votes_required: 1,
  });
  assert.deepEqual(plain(nearlyThere.ledger.filter((r) => r.step).map((r) => !!r.stepDone)),
    [false, true, true], 'the sync is never ticked — it is on the path only while it is pending');
  assert.equal(nearlyThere.pathLeft, 1, 'and the caption says how many are left');

  // With no path there is no checklist at all.
  const clean = AppView._proposalDetailsView({
    ...CONFLICTED,
    freshness: { mergeability: 'clean', behindBy: 0, mergeabilityFiles: [] },
  });
  assert.equal(clean.pathSteps, null);
  assert.equal(clean.pathLeft, null);
});

test('a step wears a mark, and a cleared one is not still coloured by the blocker', () => {
  // The change page draws the path as the card's requirements strip,
  // expanded (topic/topic-head.tsx StepsSheet): a ring per step, filled ok
  // once it has cleared and blocked when it is the red one.
  const css = read('public/css/app.css');
  assert.match(css, /\.dev-step-mark \{[^}]*border-radius: 9999px;[^}]*box-shadow: inset 0 0 0 1\.5px currentColor;/,
    'a ring, so it reads as a step rather than a status dot');
  assert.match(css, /\.dev-step-mark-done \{ background: var\(--state-ok\); color: #fff; box-shadow: none; \}/,
    'a ticked step takes the ok tone, not the row it sits in');
  assert.match(css, /\.dev-step-mark-blocked \{ background: var\(--state-blocked\);/);
  assert.doesNotMatch(css, /The path rail/, 'the rail it replaced is gone, geometry and all');
});

test('the row keys the declared checks select on are untouched', () => {
  const AppView = makeAppView();
  const keys = rowsOf(AppView, CONFLICTED).map((r) => r.key);
  for (const k of ['mergeability', 'checks', 'votes']) {
    assert.ok(keys.includes(k), `data-note="${k}" still addresses a row`);
  }
});

test('a count on a chip carries its unit', () => {
  // "Conflicts with main · 10" (files) sat beside "Behind main · 118"
  // (commits) in the same grammar, and read as commits.
  const AppView = makeAppView();
  const reason = AppView.blockReasons(CONFLICTED).find((r) => r.key === 'mergeability_conflict');
  assert.equal(reason.label, 'Conflicts with main · 3 files');
});

test('the ledger label column can hold the labels it is given', () => {
  // `nowrap` in a fixed 118px track sent "Conflicts with main" across the
  // gap and into its own sentence.
  const css = read('public/css/app.css');
  assert.match(css, /\.dev-ledger-k \{[^}]*white-space: normal;/);
  assert.doesNotMatch(css, /\.dev-ledger-k \{ font-weight: 600; white-space: nowrap; \}/);
});

test('the declared checks match what the demo fixture actually renders', () => {
  // The three browser checks for this change were written against the state
  // I had in my head rather than the one the mock serves: mk() defaults
  // every demo proposal to check_state 'passing', so 9000034 conflicts with
  // main while its checks are GREEN. That is the interesting case — one
  // step outstanding, one cleared — and asserting the demoted wording on it
  // could never have passed. This pins the fixture's real shape so the
  // declared checks and the code cannot drift apart again silently.
  const AppView = makeAppView();
  AppView._proposalsCtx = { majority: 4, activeUsers: 9, locked: false };
  const d = AppView._proposalDetailsView({
    id: 9000034, status: 'promoted', username: 'staging-tester', source: 'native',
    check_state: 'passing', test_results: [{ name: 'App loads', status: 'pass', path: '/' }],
    yes_count: 3, no_count: 0, votes_required: 4,
    behind_main: 8, freshness_behind_by: 8, mergeability: 'conflict',
    mergeability_files: ['a.js', 'b.js', 'c.js', 'd.js', 'e.js', 'f.js', 'g.js'],
    mergeability_files_complete: true,
  });
  assert.equal(d.pathSteps, 3);
  assert.equal(d.pathLeft, 2, 'two steps still to clear (on the model; the ledger draws no caption)');
  const steps = d.ledger.filter((r) => r.step);
  assert.deepEqual(plain(steps.map((r) => [r.key, !!r.stepDone])),
    [['mergeability', false], ['checks', true], ['votes', false]]);
  // The declared checks read the sync step's first word and its bare label:
  // "Syncing." in the warn tone, and nobody named under "Sync with main".
  const sync = find(d.ledger, 'mergeability');
  assert.deepEqual(plain(sync.text[0]), { b: 'Syncing.', tone: 'warn' });
  assert.equal(sync.sub, null);
  assert.equal(find(d.ledger, 'checks').sub, null, 'no run stamp on this fixture, and no "automatic, after 1"');
  assert.match(sync.text.join(''),
    /Main has moved 8 commits ahead, and 7 files changed on both sides/);
});

test('the sync sentence reads as it always has for every pair of counts, and each count has its own plural', () => {
  const AppView = makeAppView();
  const sentence = (state, behindBy, files) => {
    const pr = {
      ...CONFLICTED,
      ...(state === 'blocked' ? { integration: { blockReasons: ['unresolvable'] } }
        : state === 'afterVote' ? { integration: { blockReasons: ['awaiting_approval'] } }
          : state === 'resolvingNow' ? { integration: { blockReasons: ['integrating'] } }
            : { integration: { blockReasons: [] } }),
      freshness: {
        ...CONFLICTED.freshness, behindBy,
        mergeabilityFiles: Array.from({ length: files }, (_, i) => `f${i}.js`),
      },
    };
    return find(rowsOf(AppView, pr), 'mergeability').text.map((part) => (typeof part === 'string' ? part : part.b)).join('');
  };
  // The English this row had before each count chose its own form.
  const before = (state, behindBy, files) => {
    const lead = state === 'blocked' ? 'Blocked.' : 'Syncing.';
    const moved = behindBy > 0 ? `Main has moved ${behindBy} ${behindBy === 1 ? 'commit' : 'commits'} ahead` : 'Main has moved ahead';
    const overlap = files === 1 ? '1 file changed on both sides' : files ? `${files} files changed on both sides` : 'the two changes touch the same lines';
    const tail = {
      blocked: ', so the automatic sync cannot finish this one.',
      resolvingNow: '. Homeroom is resolving it now, then it tries the merge again.',
      afterVote: '. Homeroom resolves it once the group approves, then tries the merge again.',
      automatic: '. Homeroom resolves it automatically, then tries the merge again.',
    }[state];
    return `${lead} ${moved}, and ${overlap}${tail}`;
  };
  for (const state of ['blocked', 'resolvingNow', 'afterVote', 'automatic']) {
    for (const behindBy of [0, 1, 2, 21, 118]) {
      for (const files of [0, 1, 2, 5, 21]) {
        assert.equal(sentence(state, behindBy, files), before(state, behindBy, files), `${state} ${behindBy} ${files}`);
      }
    }
  }
  // Each count is the plural `count` of its own message: no English test of "=== 1" picks a form.
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '../public/js/app-view.js'), 'utf8');
  assert.match(src, /moved: PlatformI18n\.t\('changes:ledger\.sync\.fact\.moved', \{ count: behindN \}\)/);
  assert.match(src, /overlap: PlatformI18n\.t\('changes:ledger\.sync\.fact\.overlap', \{ count: filesN \}\)/);
  assert.match(src, /_boldLeadText\(ids\.aheadFiles, \{ count: filesN \}, tone\)/);
  assert.doesNotMatch(src, /conflictFiles\.length === 1 \? 'oneFile'/);
  const { message } = require('./lib/platform-i18n');
  assert.equal(message('changes:ledger.sync.fact.overlap', { count: 1 }), '1 file changed on both sides');
  assert.equal(message('changes:ledger.sync.fact.overlap', { count: 21 }), '21 files changed on both sides');
});

