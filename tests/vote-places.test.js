'use strict';

// ONE YELLOW VOTE ON A THREAD PAGE, AND ALWAYS ONE TO REACH (11 Dec 2026).
//
// #7686 gave the description card a Vote of its own beside the status card's
// over the reply box; on a page of middling length both were on screen, both
// yellow. Now, while the viewer can vote and has not, Vote is in three
// places, the thread's head, the description card and the status card, and
// exactly one is the yellow primary: the description card's while it is on
// screen, else the status card's while it is, else the head's. Once they
// voted there is no Vote anywhere: the head says how they voted and the two
// cards offer Take back my vote and Try it with the count.
//
// What this pins, without a browser (tests/vote-places-browser.test.js
// scrolls a real page):
//   1. Whose vote it is (voteStanding): one to cast, one cast, or neither.
//   2. Which place is yellow for every combination of what is on screen,
//      and that the three places together always draw exactly one yellow
//      Vote, and none once the viewer voted.
//   3. The edge: a button counts as on screen at three quarters and stops
//      at a quarter, so one at an edge does not flicker.
//   4. The three places as drawn: the head's Vote (or its "You voted yes",
//      or the shortcut in any other state), the description card's row and
//      the status card.
//   5. The one place that decides it, and the pages handing it to all three.
//
// Run with: node --test tests/vote-places.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadTsx, renderToHtml, createElement } = require('./lib/render-tsx');
const { message } = require('./lib/platform-i18n');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const TOPIC = 'frontend/src/features/dev-board/topic';
const PLACES = `${TOPIC}/vote-places.ts`;
const CARD = `${TOPIC}/status-card.tsx`;

const model = loadTsx(`${TOPIC}/status-card-model.ts`);
const places = loadTsx(PLACES);

const member = { signedIn: true, member: true };
const can = { approve: true, askChanges: true, tryIt: true, rerun: true, readPlan: true };
const open = (extra = {}) => model.statusView({
  kind: 'change', row: null, phase: 'vote', tally: { yes: 0, needed: 2 }, waiting: 2, viewer: member, can, ...extra,
});
const voted = (side = 'yes') => open({ myVote: side, tally: { yes: side === 'yes' ? 1 : 0, needed: 2 }, waiting: 1, can: { ...can, takeBack: true } });

test('whose vote it is: one to cast, one already cast, or neither (and the page draws what it always drew)', () => {
  const { voteStanding } = places;
  assert.equal(voteStanding(open()), 'cast', 'up for a vote, not voted');
  assert.equal(voteStanding(voted('yes')), 'voted');
  assert.equal(voteStanding(voted('no')), 'voted');
  // The vote open while its tests run, or after they failed: the vote was
  // one of the grey buttons there and stays one; nothing of the three.
  const testing = model.statusView({ kind: 'change', row: null, phase: 'testing', viewer: member, can });
  assert.equal(testing.primary, null);
  assert.equal(voteStanding(testing), null, 'tests still running');
  const failed = model.statusView({ kind: 'change', row: null, phase: 'failed', fix: 'waiting', viewer: member, can: { ...can, fix: true } });
  assert.equal(failed.primary, 'fix');
  assert.equal(voteStanding(failed), null, 'Fix it is what its author is asked');
  assert.equal(voteStanding(model.statusView({ kind: 'change', row: null, phase: 'failed', fix: 'waiting', viewer: member, can })), null, 'its tests failed, for anyone else');
  assert.equal(voteStanding(model.statusView({ kind: 'change', row: null, phase: 'testing', myVote: 'yes', viewer: member, can: { ...can, takeBack: true } })), null, 'voted while its tests run: as before');
  // A request's page whose one change is up for a vote: the same.
  assert.equal(voteStanding(model.statusView({ kind: 'request', row: { stage: 'up_for_vote' }, phase: 'vote', viewer: member, can })), 'cast');
  // A viewer who may not vote: Join stands in for it.
  assert.equal(voteStanding(open({ viewer: { signedIn: true, member: false }, can: { ...can, join: true } })), null, 'a non-member');
  assert.equal(voteStanding(open({ viewer: { signedIn: false, member: null } })), null, 'signed out');
  // No vote to send from here (an update on its way), or none open.
  assert.equal(voteStanding(open({ can: { tryIt: true } })), null);
  assert.equal(voteStanding(model.statusView({ kind: 'change', row: null, phase: 'approved', viewer: member, can })), null, 'approved');
  assert.equal(voteStanding(model.statusView({ kind: 'change', row: null, phase: 'live', viewer: member, can })), null, 'merged and live');
  assert.equal(voteStanding(model.statusView({ kind: 'request', row: { stage: 'building' }, viewer: member, can })), null, 'no vote in the state');
  // Voted, but it cannot be taken back from here: nothing of the three.
  assert.equal(voteStanding(open({ myVote: 'yes', can: { tryIt: true } })), null);
});

test('which Vote is yellow, for every combination of what is on screen', () => {
  const { primaryVotePlace } = places;
  const states = [true, false, null];
  const want = (description, card) => (description ? 'description' : card ? 'card' : 'head');
  for (const description of states) {
    for (const card of states) {
      assert.equal(primaryVotePlace({ description, card }), want(description, card), `description ${description}, card ${card}`);
    }
  }
  // The named cases.
  assert.equal(primaryVotePlace({ description: true, card: true }), 'description', 'both on screen: the description card\'s');
  assert.equal(primaryVotePlace({ description: false, card: true }), 'card', 'scrolled to the chat card');
  assert.equal(primaryVotePlace({ description: false, card: false }), 'head', 'the middle of a long discussion');
  assert.equal(primaryVotePlace({ description: null, card: null }), 'head', 'not read yet: the head, which is always on screen');
});

test('the three places together: exactly one yellow Vote while it is owed, none once voted', () => {
  const { primaryVotePlace, placeActions, voteStanding } = places;
  const states = [true, false, null];
  for (const view of [open(), open({ can: { approve: true, tryIt: true } }), model.statusView({ kind: 'request', row: { stage: 'up_for_vote' }, phase: 'vote', viewer: member, can })]) {
    const standing = voteStanding(view);
    assert.equal(standing, 'cast');
    const row = model.voteRow(view);
    for (const description of states) {
      for (const card of states) {
        const p = { standing, place: primaryVotePlace({ description, card }) };
        const head = p.place === 'head' ? 1 : 0;
        const inRow = placeActions(row.actions, p, 'description').filter((a) => a.primary);
        const inCard = placeActions(view.actions, p, 'card').filter((a) => a.primary);
        assert.equal(head + inRow.length + inCard.length, 1, `${view.key}: one yellow (description ${description}, card ${card})`);
        for (const a of [...inRow, ...inCard]) assert.equal(a.id, 'approve', 'the yellow one is the Vote');
        // Every Vote is drawn, only its colour changes; the order stays.
        assert.deepEqual(placeActions(row.actions, p, 'description').map((a) => a.id), row.actions.map((a) => a.id));
        assert.deepEqual(placeActions(view.actions, p, 'card').map((a) => a.id), view.actions.map((a) => a.id));
        assert.equal(placeActions(view.actions, p, 'card')[0].id, 'approve', 'Vote leads the card whatever its colour');
      }
    }
  }
  // Voted: no Vote anywhere, Take back my vote and Try it in both cards.
  const v = voted();
  const p = { standing: voteStanding(v), place: 'head' };
  assert.equal(p.standing, 'voted');
  assert.ok(!v.actions.some((a) => a.id === 'approve' || a.id === 'askChanges'), 'no Vote in the card');
  assert.deepEqual(placeActions(model.voteRow(v).actions, p, 'description').map((a) => a.id), ['takeBack', 'tryIt']);
  assert.ok(placeActions(v.actions, p, 'card').every((a) => !a.primary), 'nothing yellow');
  // Any other state's buttons are left exactly as they were.
  const failed = model.statusView({ kind: 'change', row: null, phase: 'failed', fix: 'waiting', viewer: member, can: { ...can, fix: true } });
  assert.deepEqual(placeActions(failed.actions, { standing: null, place: 'card' }, 'card'), failed.actions);
  assert.deepEqual(placeActions(failed.actions, null, 'card'), failed.actions);
});

test('on screen: the button itself, below the head and above the reply box, with no flicker at an edge', () => {
  const { nextSeen, shownRatio, SEEN_ENTER, SEEN_LEAVE } = places;
  assert.equal(SEEN_ENTER, 0.75);
  assert.equal(SEEN_LEAVE, 0.25);
  const band = { top: 80, bottom: 700 };
  const box = (top, height = 40) => ({ top, bottom: top + height, height, width: 90 });
  assert.equal(shownRatio(box(200), band), 1, 'wholly in view');
  assert.equal(shownRatio(box(20), band), 0, 'under the head');
  assert.equal(shownRatio(box(60), band), 0.5, 'half under the head');
  assert.equal(shownRatio(box(680), band), 0.5, 'half behind the reply box');
  assert.equal(shownRatio(box(720), band), 0, 'below the reply box');
  assert.equal(shownRatio({ top: 200, bottom: 200, height: 0, width: 0 }, band), 0, 'not laid out (folded away with the keyboard up)');
  // The first reading splits at half.
  assert.equal(nextSeen(null, 0.5), true);
  assert.equal(nextSeen(null, 0.49), false);
  // After it, a button half in view stays what it was, either way.
  assert.equal(nextSeen(true, 0.5), true, 'on screen until under a quarter shows');
  assert.equal(nextSeen(true, 0.26), true);
  assert.equal(nextSeen(true, 0.25), false);
  assert.equal(nextSeen(false, 0.5), false, 'off screen until three quarters show');
  assert.equal(nextSeen(false, 0.74), false);
  assert.equal(nextSeen(false, 0.75), true);
  // A button resting at an edge, read again frame after frame, never swaps.
  for (const start of [true, false]) {
    let seen = start;
    for (const ratio of [0.5, 0.45, 0.55, 0.5, 0.3, 0.7, 0.5]) seen = nextSeen(seen, ratio);
    assert.equal(seen, start, `resting at the edge from ${start ? 'on' : 'off'} screen`);
  }
});

test('the head: Vote (yellow or grey), "You voted yes" once voted, the shortcut in any other state', () => {
  const card = loadTsx(CARD);
  const pressed = [];
  const approve = {
    label: 'Vote',
    short: message('project:card.vote.face.vote'),
    render: (cls, words) => createElement('button', { type: 'button', className: cls, 'data-vote-face': 'yes', onClick: () => pressed.push('approve') }, words || 'Vote'),
  };
  const anchor = { current: null };
  const head = (view, p) => renderToHtml(createElement(card.StatusHead, { view, buttons: { approve, tryIt: { label: 'Try it', run() {} } }, places: { anchor, ...p } }));
  const yellow = head(open(), { standing: 'cast', place: 'head' });
  assert.equal(yellow, `<span class="contents" data-head-vote="" data-head-vote-primary=""><button type="button" class="dev-status-jump dev-status-head-vote" data-vote-face="yes">${message('project:card.vote.face.vote')}</button></span>`);
  const grey = head(open(), { standing: 'cast', place: 'card' });
  assert.equal(grey, `<span class="contents" data-head-vote=""><button type="button" class="dev-status-jump dev-status-head-vote dev-status-head-vote-quiet" data-vote-face="yes">${message('project:card.vote.face.vote')}</button></span>`);
  assert.doesNotMatch(grey, /data-status-jump/, 'a vote has no shortcut: the head holds the vote itself');
  // Voted: a check and how they voted, no button.
  const yes = head(voted('yes'), { standing: 'voted', place: 'head' });
  assert.match(yes, new RegExp(`^<span class="dev-status-head-voted" data-head-voted="yes" title="${message('project:topic.status.head.votedYes')}"><svg[^>]*class="[^"]*dev-status-head-voted-check`));
  assert.match(yes, new RegExp(`<span class="dev-status-head-voted-words">${message('project:topic.status.head.votedYes')}</span></span>$`));
  assert.doesNotMatch(yes, /<button|data-head-vote=/);
  assert.match(head(voted('no'), { standing: 'voted', place: 'head' }), new RegExp(message('project:topic.status.head.votedNo')));
  assert.equal(message('project:topic.status.head.votedYes'), 'You voted yes');
  assert.equal(message('project:topic.status.head.votedNo'), 'You voted no');
  // Any other state: the shortcut's slot, as before (empty until measured).
  const plan = model.statusView({ kind: 'request', row: { stage: 'waiting_for_you', why: 'plan' }, viewer: member, can: { build: true } });
  assert.equal(head(plan, { standing: null, place: 'head' }), '<span class="contents" data-status-jump-slot=""></span>');
  const outsider = open({ viewer: { signedIn: true, member: false }, can: { ...can, join: true } });
  assert.equal(head(outsider, { standing: null, place: 'head' }), '<span class="contents" data-status-jump-slot=""></span>', 'a non-member keeps Join\'s shortcut');
  // A press that is not drawn by its owner is the page's own press.
  const plain = renderToHtml(createElement(card.StatusHead, { view: open(), buttons: { approve: { label: 'Vote', short: 'Vote', act: 'castVote', run() {} } }, places: { anchor, standing: 'cast', place: 'head' } }));
  assert.equal(plain, '<button type="button" class="dev-status-jump dev-status-head-vote" data-act="castVote" data-head-vote="" data-head-vote-primary="">Vote</button>');
});

test('the two cards: every Vote drawn, yellow only where the rule says; after voting Take back my vote and the count', () => {
  const card = loadTsx(CARD);
  const anchor = { current: null };
  const buttons = {
    approve: { label: 'Vote', run() {} },
    askChanges: { label: 'Ask for changes', run() {} },
    takeBack: { label: 'Take back my vote', run() {} },
    tryIt: { label: 'Try it', run() {} },
    rerun: { label: 'Run the checks again', run() {} },
    readPlan: { label: 'Read plan', run() {} },
  };
  const acts = (html, attr) => [...html.matchAll(new RegExp(`<button[^>]*class="([^"]+)"[^>]*${attr}="([a-zA-Z]+)"([^>]*)>`, 'g'))]
    .map((m) => `${m[3].includes(`${attr.replace('-act', '-primary')}=""`) ? '*' : ''}${m[2]}:${m[1]}`);
  const row = (view, p) => renderToHtml(createElement(card.StatusVoteRow, { view, buttons, places: p && { anchor, ...p } }));
  const status = (view, p) => renderToHtml(createElement(card.StatusCard, { view, buttons, places: p && { anchor, ...p } }));

  for (const place of ['head', 'description', 'card']) {
    const r = row(open(), { standing: 'cast', place });
    assert.match(r, /^<div class="contents" data-status-vote-slot=""><div class="dev-status-vote" data-status-vote="vote" role="group"/, `${place}: the row is always drawn while the vote is owed, even before any layout is read`);
    assert.deepEqual(acts(r, 'data-status-vote-act'), [
      place === 'description' ? '*approve:dev-request-primary' : 'approve:gc-vote-btn',
      'askChanges:gc-vote-btn', 'tryIt:gc-vote-btn',
    ], `${place}: the row`);
    const c = status(open(), { standing: 'cast', place });
    assert.deepEqual(acts(c, 'data-status-act')[0], place === 'card' ? '*approve:dev-request-primary' : 'approve:gc-vote-btn', `${place}: the card`);
    assert.equal((c.match(/data-status-primary=""/g) || []).length, place === 'card' ? 1 : 0, `${place}: nothing else in the card is yellow`);
  }
  // Voted: both cards offer Take back my vote and Try it, and the row says the count.
  const v = voted('yes');
  const r = row(v, { standing: 'voted', place: 'head' });
  assert.deepEqual(acts(r, 'data-status-vote-act'), ['takeBack:gc-vote-btn', 'tryIt:gc-vote-btn']);
  assert.match(r, /<p class="dev-status-vote-line" data-status-vote-line="">1 of 2 yes · 1 waiting · You voted yes<\/p>/);
  const c = status(v, { standing: 'voted', place: 'head' });
  assert.deepEqual(acts(c, 'data-status-act').filter((a) => /takeBack|tryIt/.test(a)), ['takeBack:gc-vote-btn', 'tryIt:gc-vote-btn']);
  assert.doesNotMatch(c + r, /data-status-act="approve"|data-status-vote-act="approve"|data-status-primary|data-status-vote-primary/, 'no Vote anywhere');
  // A non-member: the row waits for the layout, as #7686 drew it.
  const outsider = open({ viewer: { signedIn: true, member: false }, can: { ...can, join: true } });
  assert.equal(row(outsider, { standing: null, place: 'head' }), '<div class="contents" data-status-vote-slot=""></div>');
  // No places handed in: the card as it was.
  assert.match(status(open()), /<button type="button" class="dev-request-primary" data-status-act="approve" data-status-primary="">Vote<\/button>/);
});

test('one place decides it, read before paint, on scroll and on resize; the pages hand it to all three', () => {
  const src = read(PLACES);
  assert.match(src, /export function useVotePlaces\(/);
  assert.match(src, /useLayoutEffect\(\(\) => \{/, 'read after every commit, before the browser paints: the first frame has its one yellow Vote');
  assert.match(src, /scroller\.addEventListener\('scroll', update, \{ passive: true \}\);/, 'follows scrolling');
  assert.match(src, /window\.addEventListener\('resize', update\);/, 'and the window\'s size');
  assert.match(src, /new ResizeObserver\(\(\) => update\(\)\)/, 'and the size of the scroller, its parts, the head and the reply box');
  assert.match(src, /flushSync\(\(\) => setPlace\(next\)\)/, 'a swap lands in the frame that caused it');
  assert.match(src, /document\.getElementById\('platform-tabs'\)/, 'not under a phone\'s tab bar');
  assert.match(src, /':scope > \.dev-request-sheet > \.dev-request-bar \.messages-thread-header'/, 'not under the pinned head');
  assert.match(src, /':scope > \.dev-request-sheet > :is\(\.messages-composer, \.platform-safe-bar\)'/, 'not behind the reply box');
  assert.match(src, /export const DESCRIPTION_VOTE = '\[data-status-vote-act="approve"\]';/);
  assert.match(src, /export const CARD_VOTE = '#gc-thread-status \[data-status-act="approve"\]';/);

  const cardSrc = read(CARD);
  assert.match(cardSrc, /const shown = placeActions\(view\.actions, places, 'card'\)\.filter/, 'the status card reads it');
  assert.match(cardSrc, /const shown = vote \? placeActions\(vote\.actions, places, 'description'\)\.filter/, 'the description card reads it');
  assert.match(cardSrc, /const primary = places\.place === 'head';/, 'the head reads it');
  for (const file of ['request-head.tsx', 'change-head.tsx']) {
    const head = read(`${TOPIC}/${file}`);
    assert.equal((head.match(/useVotePlaces\(/g) || []).length, 1, `${file}: asked once`);
    assert.match(head, /const places = useVotePlaces\(status\);/, file);
    assert.match(head, /<StatusHead view=\{status\} buttons=\{buttons\} places=\{places\} \/>/, `${file}: the head`);
    assert.match(head, /<StatusCard view=\{status\} buttons=\{buttons\} places=\{places\}/, `${file}: the status card`);
    assert.match(head, /<StatusVoteRow view=\{status\} buttons=\{buttons\} places=\{places\} \/>/, `${file}: the description card`);
  }
  const css = read('public/css/app.css');
  assert.match(css, /\.dev-status-head-vote\.dev-status-head-vote-quiet \{ background: var\(--bg-tertiary\); color: var\(--text-primary\); box-shadow: none; \}/, 'the grey head Vote is the cards\' grey pill');
  assert.match(css, /\.dev-status-head-voted \{\s+flex: 0 1 auto; align-self: center; min-width: 0; max-width: 42%;/);
});
