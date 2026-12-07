'use strict';

// The Before and after card leads with one short line when a run failed, and
// folds the screenshot agent's own reason behind Show more
// (review-flow/shots-reason.tsx). Its parts are read one sentence per line,
// and a "name: a, b, c" sentence as a list. These call the real view builder
// (public/js/app-view.js `_shotsSentence`, `_shotsView`, `_changeShotsView`)
// and the real splitter, so the words and the layout a person reads are what
// is checked.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadAppView, plain } = require('./lib/app-view-vm');
const { loadTsx } = require('./lib/render-tsx');
const { message } = require('./lib/platform-i18n');

const REASON = 'On the after copy the line read "6 of 18 done · points updating" only for an instant '
  + 'while the page loaded, then settled to "1,410 pts · 6 of 18 done". The fixture member has no finished '
  + 'challenge that is waiting to be credited, so the steady state can’t be reached here. Holding '
  + '/api/v4/season-events/900501 had no effect (hitCount 0), and the points request is under '
  + '/challenges-api/, which the hold tool does not accept. Demo data that did not load on the before copy: '
  + 'seedStagingAppGroups (skipped: no project Gym Tracker), seedStagingGuestDiscussion (skipped: '
  + 'staging-guest-page-busy already has a discussion), reservePreviewReviewerIds (nothing: changed no rows), '
  + 'seedAdmin (nothing: changed no rows), seedCaptureAdminUser (nothing: changed no rows) and 15 more.';

test('a failed reason is one sentence per line, and a "name: a, b, c" sentence becomes a list', () => {
  const { reasonParts } = loadTsx('frontend/src/features/review-flow/shots-reason.tsx');
  const parts = plain(reasonParts(REASON));
  assert.equal(parts.length, 4);
  assert.equal(parts[0].text, 'On the after copy the line read "6 of 18 done · points updating" only for an '
    + 'instant while the page loaded, then settled to "1,410 pts · 6 of 18 done".');
  assert.equal(parts[1].text, 'The fixture member has no finished challenge that is waiting to be credited, '
    + 'so the steady state can’t be reached here.');
  assert.equal(parts[2].text, 'Holding /api/v4/season-events/900501 had no effect (hitCount 0), and the '
    + 'points request is under /challenges-api/, which the hold tool does not accept.');
  assert.deepEqual(parts[3], {    text: 'Demo data that did not load on the before copy:',
    items: [
      'seedStagingAppGroups (skipped: no project Gym Tracker)',
      'seedStagingGuestDiscussion (skipped: staging-guest-page-busy already has a discussion)',
      'reservePreviewReviewerIds (nothing: changed no rows)',
      'seedAdmin (nothing: changed no rows)',
      'seedCaptureAdminUser (nothing: changed no rows) and 15 more',
    ],
  });
});

test('a reason with no sentence break stays one paragraph, and an empty reason has no parts', () => {
  const { reasonParts } = loadTsx('frontend/src/features/review-flow/shots-reason.tsx');
  assert.deepEqual(plain(reasonParts('The run stopped.')), [{ text: 'The run stopped.' }]);
  assert.deepEqual(plain(reasonParts('')), []);
  assert.deepEqual(plain(reasonParts(null)), []);
});

test('a failed run keeps its short sentence and exposes the reason separately', () => {
  const AppView = loadAppView();
  const shots = { state: 'failed', failureCode: 'shots_agent_failed', failureReason: REASON };
  const view = plain(AppView._shotsView(shots));
  assert.equal(view.sentence, message('changes:shots.sentence.couldNot'));
  assert.equal(view.sentence, 'Couldn’t take the before & after screenshots.');
  assert.doesNotMatch(view.sentence, /On the after copy|1,410 pts/);
  assert.equal(view.reason, REASON);
  const copy = plain(AppView._shotsStateCopy(shots).failed);
  assert.deepEqual(copy.slice(0, 2), [
    message('changes:shots.state.couldNot.label'),
    message('changes:shots.state.couldNot.detail'),
  ]);
  assert.equal(copy[2], REASON);
});

test('the change-specific and stopped failures also keep their own fixed sentence', () => {
  const AppView = loadAppView();
  for (const [code, sentenceId] of [
    ['shots_change_failed', 'changes:shots.sentence.changeFailed'],
    ['shots_stopped', 'changes:shots.sentence.stopped'],
  ]) {
    const view = plain(AppView._shotsView({ state: 'failed', failureCode: code, failureReason: REASON }));
    assert.equal(view.sentence, message(sentenceId), code);
    assert.doesNotMatch(view.sentence, /On the after copy/, code);
    assert.equal(view.reason, REASON, code);
  }
});

test('a database-busy run never folds the driver\'s words', () => {
  const AppView = loadAppView();
  const view = plain(AppView._shotsView({
    state: 'failed', failureCode: 'database_busy', failureReason: 'driver: connection terminated',
  }));
  assert.equal(view.reason, null);
  assert.equal(plain(AppView._shotsStateCopy({ state: 'failed', failureCode: 'database_busy' }).failed).length, 2);
});

test('the Before and after card and the previous version\'s line carry the reason', () => {
  const AppView = loadAppView();
  const failed = { state: 'failed', failureCode: 'shots_agent_failed', failureReason: REASON };
  const card = plain(AppView._changeShotsView('proposal', { id: 7, shots: failed }));
  assert.equal(card.reason, REASON);
  assert.equal(card.line, message('changes:shots.sentence.couldNot'));
  assert.doesNotMatch(card.line, /On the after copy/);

  const previous = {
    state: 'verified', claims: [], artifacts: [{
      id: 'a'.repeat(32), storyId: 'change', viewport: 'desktop', side: 'base', variant: 'context', media: 'png',
      url: `/api/apps/demo/proposals/7/shots/${'a'.repeat(32)}`,
    }],
  };
  const withPrevious = plain(AppView._changeShotsView('proposal', { id: 7, shots: { ...failed, previous } }));
  assert.ok(withPrevious.previous, 'the previous version\'s picture stays');
  assert.equal(withPrevious.previous.detail, message('changes:shots.sentence.couldNot'));
  assert.equal(withPrevious.previous.reason, REASON);
});

test('the card, the previous line and the run panel all draw ShotsReason', () => {
  const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  const card = read('frontend/src/features/dev-board/topic/change-head.tsx');
  assert.match(card, /<ShotsReason text=\{s\.reason\} \/>/);
  assert.match(card, /<ShotsReason text=\{p\.reason\} \/>/);
  const panel = read('frontend/src/features/review-flow/shots-panel.tsx');
  assert.match(panel, /<ShotsReason text=\{copy\[2\]\} \/>/);
  const reason = read('frontend/src/features/review-flow/shots-reason.tsx');
  assert.match(reason, /data-shots-reason-toggle/);
  assert.match(reason, /changes:shots\.reason\.showMore/);
  assert.match(reason, /changes:shots\.reason\.showLess/);
});
