'use strict';

// THE STATUS CARD OVER THE REPLY BOX (10 Dec 2026). A request's page and a
// change's own page said where the thread stands in up to four places, two of
// them bold lines with nothing under them. Now one card says it, the last
// thing in the thread over the reply box, and the head's shortcut takes a
// reader who scrolled away back to its main button.
//
// What this pins, without a browser and without a database:
//   1. The model (frontend/src/features/dev-board/topic/status-card-model.ts),
//      a pure function: the state a row and a change's phase put it in, its
//      icon, its words, its short fact and one sentence, its five steps, and
//      its buttons with the one expected of the viewer first, for members,
//      non-members (Join in place of what takes part) and signed-out
//      visitors (none).
//   2. Every sentence and word it names is in the catalog.
//   3. The shortcut's rule: shown only while something is expected of the
//      viewer and neither the card nor, for a vote, the vote panel is on
//      screen; it goes to whichever of them is nearer.
//   4. The card's markup, and that it reuses the private thread's step line.
//   5. The page wiring: the host is the scroller's last child, the request's
//      and the change's heads draw the card and pass the shortcut, and the
//      pill is drawn in every state with a row (Reading it included).
//
// Run with: node --test tests/thread-status-card.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadTsx, renderToHtml, createElement } = require('./lib/render-tsx');
const { message } = require('./lib/platform-i18n');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const TOPIC = 'frontend/src/features/dev-board/topic';
const MODEL = `${TOPIC}/status-card-model.ts`;
const CARD = `${TOPIC}/status-card.tsx`;

const model = loadTsx(MODEL);

const member = { signedIn: true, member: true };
const row = (stage, extra = {}) => ({ stage, ...extra });
const view = (input) => model.statusView({ kind: 'request', viewer: member, can: {}, ...input });
const ids = (v) => v.actions.map((a) => `${a.primary ? '*' : ''}${a.id}`);

test('each state the row can be in, read off its stage, its why and its line', () => {
  const key = (r, extra = {}) => model.statusKey({ kind: 'request', row: r, ...extra });
  assert.equal(key(null), 'notStarted', 'nothing stored yet');
  assert.equal(key(row('reading', { line: { code: 'queued', place: 1 } })), 'notStarted');
  assert.equal(key(row('reading', { words: { stage: { id: 'core:work.stage.notStarted' } } })), 'notStarted');
  assert.equal(key(row('reading')), 'reading');
  assert.equal(key(row('planning')), 'planning');
  assert.equal(key(row('waiting_for_you', { why: 'question' })), 'question');
  assert.equal(key(row('waiting_for_you', { why: 'plan' })), 'plan');
  assert.equal(key(row('waiting_for_you', { why: 'already_works' })), 'alreadyWorks');
  assert.equal(key(row('waiting_for_you', { why: 'decide' })), 'waiting');
  assert.equal(key(row('building', { line: { code: 'held_builds' } })), 'readyToBuild');
  assert.equal(key(row('building')), 'building');
  assert.equal(key(row('checking')), 'checking');
  assert.equal(key(row('checking', { line: { code: 'shots' } })), 'shots');
  assert.equal(key(row('checking', { line: { code: 'fixing_check' } })), 'fixing');
  assert.equal(key(row('checking', { line: { code: 'syncing' } })), 'syncing');
  assert.equal(key(row('checking', { line: { code: 'checks_failing', failing: 2 } })), 'waitingFix');
  assert.equal(key(row('up_for_vote')), 'vote');
  assert.equal(key(row('going_live', { line: { code: 'github_checks' }, words: { stage: { id: 'core:work.stage.approved' } } })), 'approved');
  assert.equal(key(row('going_live', { line: { code: 'github_wait' } })), 'waitingToMerge');
  assert.equal(key(row('going_live', { line: { code: 'github_stuck' } })), 'stuck');
  assert.equal(key(row('going_live')), 'goingLive');
  assert.equal(key(row('live')), 'live');
  assert.equal(key(row('stopped')), 'stopped');
  assert.equal(key(row('reading'), { closed: true }), 'closed');
  // The change's own status is newer than any row once it is live, merging or stuck.
  assert.equal(key(row('checking'), { phase: 'live' }), 'live');
  assert.equal(key(row('up_for_vote'), { phase: 'going' }), 'goingLive');
  assert.equal(key(row('up_for_vote'), { phase: 'stuck' }), 'stuck');
  // A request's change closed does not close the request; a change's own page does.
  assert.equal(key(row('reading'), { phase: 'closed' }), 'reading');
  assert.equal(model.statusKey({ kind: 'change', row: null, phase: 'closed' }), 'closed');
  // With no row, a change's phase says it.
  assert.equal(model.statusKey({ kind: 'change', row: null, phase: 'vote' }), 'vote');
  assert.equal(model.statusKey({ kind: 'change', row: null, phase: 'failed', fix: 'fixing' }), 'fixing');
  assert.equal(model.statusKey({ kind: 'change', row: null, phase: 'failed' }), 'waitingFix');
});

test('the icon: a spinner while at work, a hand while it waits on a person, a check, a cross, a clock', () => {
  const { statusIcon } = model;
  for (const key of ['reading', 'planning', 'building', 'checking', 'shots', 'fixing', 'syncing', 'goingLive']) assert.equal(statusIcon(key), 'working', key);
  for (const key of ['question', 'plan', 'alreadyWorks', 'waiting']) assert.equal(statusIcon(key), 'asks', key);
  assert.equal(statusIcon('vote', { owed: true }), 'asks', 'a vote the viewer still has to cast');
  assert.equal(statusIcon('vote'), 'idle', 'once they voted, or may not');
  assert.equal(statusIcon('approved'), 'done');
  assert.equal(statusIcon('live'), 'live');
  for (const key of ['waitingFix', 'stuck', 'stopped']) assert.equal(statusIcon(key), 'failed', key);
  for (const key of ['notStarted', 'readyToBuild', 'waitingToMerge', 'closed']) assert.equal(statusIcon(key), 'idle', key);
  assert.equal(statusIcon('reading', { waits: true }), 'idle', 'a working stage whose row says it waits');
});

test('its words: the row\'s own stage words, a short fact, and one sentence', () => {
  // The row's words, as its requester or anyone else reads them.
  const plan = row('waiting_for_you', { why: 'plan', words: { stage: { id: 'core:work.why.plan' }, stageOthers: { id: 'core:work.whyOthers.plan' }, line: null } });
  const waiting = view({ row: plan });
  assert.deepEqual(waiting.title, { id: 'core:work.why.plan' });
  assert.deepEqual(view({ row: plan, yours: false }).title, { id: 'core:work.whyOthers.plan' });
  assert.deepEqual(waiting.sentence, { id: 'project:topic.rail.note.plan' }, 'the timeline\'s own note');
  // Its place in line is the fact, not the sentence too.
  const queued = view({ row: row('reading', { line: { code: 'queued', place: 1 }, words: { stage: { id: 'core:work.stage.notStarted' }, stageOthers: { id: 'core:work.stage.notStarted' }, line: { id: 'core:work.line.queuedAt', values: { place: 1 } } } }) });
  assert.deepEqual(queued.fact, { id: 'core:work.line.queuedAt', values: { place: 1 } });
  assert.deepEqual(queued.sentence, { id: 'project:topic.status.note.notStarted' });
  // A vote's tally, and the viewer's own vote in the sentence.
  const vote = view({ row: row('up_for_vote'), tally: { yes: 1, needed: 2 } });
  assert.deepEqual(vote.fact, { id: 'project:topic.status.fact.tally', values: { yes: 1, needed: 2 } });
  assert.deepEqual(vote.sentence, { id: 'project:topic.rail.note.vote' });
  assert.deepEqual(view({ row: row('up_for_vote'), myVote: 'yes' }).sentence, { id: 'project:topic.status.note.youApproved' });
  assert.deepEqual(view({ row: row('up_for_vote'), myVote: 'no' }).sentence, { id: 'project:topic.status.note.youAskedChanges' });
  // Homeroom bot's try, from the second on, while it works; never once it is settled.
  assert.deepEqual(view({ row: row('building'), attempt: 2 }).fact, { id: 'messages:bot.track.try', values: { number: '2' } });
  assert.equal(view({ row: row('building'), attempt: 1 }).fact, null, 'the first try says nothing');
  assert.equal(view({ row: row('live'), attempt: 2 }).fact, null, 'a settled state says no try');
  assert.equal(message('messages:bot.track.try', { number: '2' }), 'Try 2');
  // How many tests failed.
  assert.deepEqual(view({ row: row('checking', { line: { code: 'checks_failing', failing: 2 } }) }).fact, { id: 'core:work.line.checksFailingCount', values: { count: 2 } });
  // The four states the timeline never explained have sentences of their own.
  assert.deepEqual(view({ row: row('checking', { line: { code: 'syncing' } }) }).sentence, { id: 'project:topic.status.note.syncing' });
  assert.deepEqual(view({ row: row('going_live', { line: { code: 'github_wait' } }) }).sentence, { id: 'project:topic.status.note.waitingToMerge' });
  assert.deepEqual(view({ row: row('going_live', { line: { code: 'github_stuck' } }) }).sentence, { id: 'project:topic.status.note.stuck' });
  assert.deepEqual(view({ row: null }).sentence, { id: 'project:topic.status.note.notStarted' });
  // A settled change's own words, whatever an older row says.
  assert.deepEqual(view({ row: row('up_for_vote'), phase: 'live' }).title, { id: 'core:work.stage.live' });
  assert.deepEqual(model.statusView({ kind: 'request', row: row('live'), viewer: member, can: {} }, 'Dec 4').fact, { id: 'project:topic.card.foot.since', values: { when: 'Dec 4' } });
});

test('every word and sentence the card can say is in the catalog', () => {
  const said = new Set();
  const src = read(MODEL);
  for (const [, id] of src.matchAll(/'((?:core|project):[A-Za-z.]+)'/g)) said.add(id);
  assert.ok(said.size > 30);
  // Every value any of them takes, so a counted one picks its form.
  const values = { count: 1, place: 1, yes: 1, needed: 2, when: 'Dec 4' };
  for (const id of said) assert.notEqual(message(id, values), id, `${id} is in the catalog`);
  for (const id of ['project:topic.status.label', 'project:topic.status.actions', 'project:topic.status.shortcut', 'project:topic.status.short.answer',
    'project:topic.status.action.addDetail', 'project:topic.status.action.readQuestion', 'project:topic.status.action.seeChecks',
    'project:topic.status.action.seeMerge', 'project:topic.status.action.approve', 'project:topic.status.action.askChanges',
    'project:topic.status.action.takeBack', 'project:topic.status.action.tryIt', 'project:topic.status.action.openChange',
    'project:topic.status.action.openApp', 'project:topic.status.action.openAppNamed', 'project:topic.status.action.ownAgent']) {
    assert.notEqual(message(id), id, `${id} is in the catalog`);
  }
  assert.equal(message('project:topic.status.fact.tally', { yes: 1, needed: 2 }), '1 of 2 yes');
  assert.equal(message('project:topic.status.shortcut', { action: 'Build it' }), 'Go to Build it below');
});

test('the buttons: the one expected of a member first and filled, the rest secondary', () => {
  const all = Object.fromEntries(['join', 'next', 'ownAgent', 'addDetail', 'readQuestion', 'build', 'readPlan', 'changePlan', 'seeChecks', 'seeFailed', 'fix', 'tryIt', 'approve', 'askChanges', 'takeBack', 'openChange', 'seeMerge', 'openApp'].map((id) => [id, true]));
  const at = (r, extra = {}) => ids(view({ row: r, can: all, ...extra }));
  assert.deepEqual(at(null), ['*next', 'ownAgent', 'readPlan'], 'not started: ask the bot, or build it yourself');
  assert.deepEqual(at(row('reading')), ['addDetail', 'readPlan'], 'nothing is expected of anyone reading');
  assert.deepEqual(at(row('waiting_for_you', { why: 'question' })), ['*next', 'readQuestion', 'readPlan']);
  assert.deepEqual(at(row('waiting_for_you', { why: 'plan' })), ['*build', 'readPlan', 'changePlan']);
  assert.deepEqual(at(row('building', { line: { code: 'held_builds' } })), ['readPlan']);
  assert.deepEqual(at(row('checking')), ['seeChecks']);
  assert.deepEqual(at(row('checking', { line: { code: 'shots' } })), ['seeChecks', 'tryIt']);
  assert.deepEqual(at(row('checking', { line: { code: 'fixing_check' } })), ['seeFailed']);
  assert.deepEqual(at(row('checking', { line: { code: 'checks_failing' } })), ['*fix', 'seeFailed']);
  assert.deepEqual(at(row('up_for_vote')), ['*approve', 'tryIt', 'askChanges', 'readPlan']);
  assert.deepEqual(at(row('up_for_vote'), { myVote: 'yes' }), ['tryIt', 'takeBack', 'readPlan'], 'once they voted, nothing is expected of them');
  assert.deepEqual(ids(view({ row: row('up_for_vote'), can: { readPlan: true } })), ['readPlan'], 'a row up for a vote before its thread shows the change still offers the plan');
  assert.deepEqual(at(row('going_live', { line: { code: 'github_checks' }, words: { stage: { id: 'core:work.stage.approved' } } })), ['tryIt', 'openChange']);
  assert.deepEqual(at(row('going_live', { line: { code: 'github_stuck' } })), ['*seeMerge', 'openChange']);
  assert.deepEqual(at(row('live')), ['*openApp']);
  assert.deepEqual(at(row('stopped')), ['*next', 'readPlan']);
  assert.deepEqual(at(row('reading'), { closed: true }), ['next'], 'closed: Reopen, nothing expected');
  // Only what the page can press now is offered; a state none fits shows the card alone.
  assert.deepEqual(ids(view({ row: row('building'), can: {} })), []);
  assert.deepEqual(ids(view({ row: row('waiting_for_you', { why: 'plan' }), can: { readPlan: true } })), ['readPlan'], 'no Build it to press: nothing is primary');
  const v = view({ row: row('waiting_for_you', { why: 'plan' }), can: all });
  assert.equal(v.primary, 'build');
});

test('who is looking: a non-member gets Join in place of what takes part, a signed-out visitor none', () => {
  const all = { join: true, next: true, readQuestion: true, readPlan: true, build: true, changePlan: true, approve: true, askChanges: true, tryIt: true };
  const outsider = { signedIn: true, member: false };
  const as = (r, viewer, can = all) => ids(model.statusView({ kind: 'request', row: r, viewer, can }));
  assert.deepEqual(as(row('waiting_for_you', { why: 'plan' }), outsider), ['*join', 'readPlan'], 'Join is the one thing expected of them');
  assert.deepEqual(as(row('up_for_vote'), outsider), ['*join', 'tryIt', 'readPlan']);
  assert.deepEqual(as(row('waiting_for_you', { why: 'question' }), outsider), ['*join', 'readQuestion', 'readPlan']);
  assert.deepEqual(as(row('checking', { line: { code: 'shots' } }), outsider, { join: true, tryIt: true, seeChecks: true }), ['seeChecks', 'tryIt'], 'nothing to take part in: no Join');
  assert.deepEqual(as(row('waiting_for_you', { why: 'plan' }), outsider, { readPlan: true, build: true }), ['readPlan'], 'a viewer who cannot join (a view-only page) keeps what reads');
  assert.deepEqual(as(row('up_for_vote'), { signedIn: false, member: null }), [], 'a signed-out visitor sees the card alone');
  assert.deepEqual(as(row('up_for_vote'), { signedIn: true, member: null }), ['*approve', 'tryIt', 'askChanges', 'readPlan'], 'membership not known yet: nothing is held back');
  assert.equal(model.takesPart('approve'), true);
  assert.equal(model.takesPart('readPlan'), false);
  assert.equal(model.takesPart('openApp'), false);
});

test('the steps: the head\'s five, none before it started or once closed, red where it failed, green once live', () => {
  assert.equal(view({ row: null }).steps, null);
  assert.equal(view({ row: row('reading'), closed: true }).steps, null);
  assert.deepEqual(view({ row: row('waiting_for_you', { why: 'plan' }) }).steps, { step: 'plan', live: false, busy: false });
  const failed = view({ row: row('checking', { line: { code: 'checks_failing' } }), changes: [{ state: 'underway' }] });
  assert.deepEqual(failed.steps, { step: 'build', live: false, busy: true });
  assert.equal(failed.failed, true);
  assert.deepEqual(view({ row: row('live') }).steps, { step: 'live', live: true, busy: false });
  // A change's own page reads its phase.
  assert.deepEqual(model.statusView({ kind: 'change', row: null, phase: 'vote', viewer: member, can: {} }).steps, { step: 'vote', live: false, busy: false });
});

test('the shortcut in the head: only while something is expected and the card is out of view', () => {
  const { showShortcut, shortcutTarget } = model;
  assert.equal(showShortcut({ primary: 'build', cardSeen: false }), true);
  assert.equal(showShortcut({ primary: 'build', cardSeen: true }), false, 'the card is on screen');
  assert.equal(showShortcut({ primary: 'build', cardSeen: null }), false, 'not measured yet');
  assert.equal(showShortcut({ primary: null, cardSeen: false }), false, 'nothing is expected of the viewer');
  assert.equal(showShortcut({ primary: 'approve', cardSeen: false, voteSeen: true }), false, 'the vote panel is on screen');
  assert.equal(showShortcut({ primary: 'approve', cardSeen: false, voteSeen: false }), true);
  assert.equal(shortcutTarget('approve', { toCard: 900, toVote: 200 }), 'vote', 'the nearer of the two');
  assert.equal(shortcutTarget('approve', { toCard: 100, toVote: 600 }), 'card');
  assert.equal(shortcutTarget('build', { toCard: 900, toVote: 10 }), 'card', 'only a vote has a panel to go to');
  assert.equal(shortcutTarget('approve', { toCard: 900, toVote: null }), 'card');

  const src = read(CARD);
  assert.match(src, /new IntersectionObserver\(/);
  assert.match(src, /typeof IntersectionObserver !== 'function'\) return undefined;/, 'no observer, no shortcut');
  assert.match(src, /const into = target === 'vote' \? node : \(node\.closest<HTMLElement>\('#gc-thread-status'\) \|\| node\);\s+into\.scrollIntoView\?\.\(/, 'the card\'s host, whose foot clears the reply box');
  assert.match(src, /node\.focus\?\.\(\{ preventScroll: true \}\);/, 'it moves focus to the button it brings into view');
  // 10 Dec 2026: Approve is the vote picker's own button in a box-less
  // `contents` wrapper, which an observer never sees: with the wrapper
  // watched, the shortcut showed over a card that was on screen.
  assert.match(src, /marked\?\.classList\.contains\('contents'\)\s*\?\s*marked\.querySelector<HTMLElement>\('button, a\[href\]'\)/, 'the button inside a drawn button\'s wrapper is what is watched and focused');
  assert.doesNotMatch(src.slice(src.indexOf('export function StatusShortcut')), /\.run\?\.|call\(/, 'it does not act');
});

test('the card\'s markup: icon, words, the private thread\'s step line, then its buttons', () => {
  const { StatusCard } = loadTsx(CARD);
  const v = model.statusView({
    kind: 'request', row: row('waiting_for_you', { why: 'plan', words: { stage: { id: 'core:work.why.plan' }, stageOthers: { id: 'core:work.whyOthers.plan' }, line: null } }),
    viewer: member, can: { build: true, readPlan: true, changePlan: true },
  });
  const buttons = {
    build: { label: 'Build it', run() {} },
    readPlan: { label: 'Read plan', run() {} },
    changePlan: { label: 'Give input on the plan', run() {} },
  };
  const html = renderToHtml(createElement(StatusCard, { view: v, buttons }));
  assert.match(html, new RegExp(`^<section class="dev-status-card" data-status-card="plan" data-status-icon="asks" aria-label="${message('project:topic.status.label')}" tabindex="-1"><div class="dev-status-top"><span class="dev-status-icon" data-icon="asks" aria-hidden="true"><svg`));
  assert.match(html, new RegExp(`<div class="dev-status-words" role="status"><p class="dev-status-title"><b class="dev-status-state">${message('core:work.why.plan')}</b></p><p class="dev-status-sentence">${message('project:topic.rail.note.plan')}</p></div>`));
  assert.match(html, /<div class="dev-status-steps" data-status-steps="plan"><ol class="thread-change-steps"/, 'the private thread\'s step line (messages/thread-changes.tsx StepLine)');
  assert.match(html, /<div class="dev-status-acts" role="group" aria-label="[^"]+"><button type="button" class="dev-request-primary" data-status-act="build" data-status-primary="">Build it<\/button><button type="button" class="gc-vote-btn" data-status-act="readPlan">Read plan<\/button><button type="button" class="gc-vote-btn" data-status-act="changePlan">Give input on the plan<\/button><\/div><\/section>$/);
  // A state with nothing to press is the card alone.
  const alone = renderToHtml(createElement(StatusCard, { view: model.statusView({ kind: 'request', row: row('building'), viewer: member, can: {} }), buttons: {} }));
  assert.doesNotMatch(alone, /dev-status-acts/);
  assert.match(alone, /data-icon="working"/);
});

test('the pages draw it over the reply box, pass the shortcut to their heads, and always draw the pill', () => {
  const shell = read('frontend/src/features/group-chat/thread-shell.tsx');
  assert.match(shell, /\{decision \? null : <div id="gc-thread-status" className="dev-thread-status" \/>\}\s*<\/ThreadPage>/, 'the scroller\'s last child, so new replies arrive above it');
  for (const file of ['request-head.tsx', 'change-head.tsx']) {
    const src = read(`${TOPIC}/${file}`);
    assert.match(src, /const statusHost = host\('gc-thread-status'\);/, file);
    assert.match(src, /createPortal\(<StatusCard view=\{status\} buttons=\{buttons\}/, file);
    assert.match(src, /<StatusShortcut primary=\{status\.primary\} label=\{primary \? primary\.short \|\| primary\.label : ''\} stateKey=\{status\.key\} \/>/, file);
    assert.match(src, /\{shortcut\}\s*\{menuKey \? \(/, `${file}: the shortcut comes before the ⋯`);
  }
  // The vote: the card's Approve and Ask for changes open the vote panel's own picker.
  assert.match(read(`${TOPIC}/status-parts.tsx`), /<VoteButton yes=\{yes\} no=\{no\} face=\{\{ side, label, className: cls \}\} \/>/);
  assert.match(read('frontend/src/features/dev-board/card/dev-card.tsx'), /const startSide = \(\): 'yes' \| 'no' => \(face \? face\.side : \(mine === 'no' \? 'no' : 'yes'\)\);/);

  const { requestPill, threadLayout } = loadTsx(`${TOPIC}/thread-model.ts`);
  const layout = threadLayout(null, { type: 'request', id: 1 });
  const say = (id) => id;
  assert.equal(requestPill(layout, { stage: 'reading' }, say).key, 'reading', 'Reading it has its pill');
  assert.equal(requestPill(layout, { stage: 'planning' }, say).key, 'planning');
  assert.equal(requestPill(layout, { stage: 'waiting_for_you', why: 'plan' }, say).key, 'waiting_for_you');
  assert.deepEqual([requestPill(layout, 'closed', say).key, requestPill(layout, 'closed', say).label], ['closed', 'core:work.stage.closed']);

  const css = read('public/css/app.css');
  assert.match(css, /\.dev-status-icon \{\s+flex: none; display: inline-flex; align-items: center; justify-content: center;\s+width: 40px; height: 40px; border-radius: 999px;/);
  assert.match(css, /\.dev-status-state \{ min-width: 0; font-size: 15px; line-height: 20px; font-weight: 650;/);
  assert.match(css, /\.dev-status-sentence \{ margin: 2px 0 0; font-size: 13px;/);
  assert.match(css, /html:is\(\.un-kb, \.platform-kb-open\) \.dev-status-card :is\(\.dev-status-sentence, \.dev-status-steps, \.dev-status-acts, \[data-request-plan-refused\]\) \{ display: none; \}/, 'with the keyboard up on a phone it folds to its title line');
  assert.match(css, /\.dev-status-jump \{\s+flex: 0 1 auto; align-self: center; min-width: 0; max-width: 42%;/, 'the shortcut takes its room from the title, never the ⋯');
});
