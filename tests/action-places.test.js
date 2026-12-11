'use strict';

// ONE YELLOW MAIN ACTION ON A THREAD PAGE, AND ALWAYS ONE TO REACH
// (11 Dec 2026).
//
// Whatever the state expects of the viewer (the status card's one primary
// button: the request's next step, Build it, Fix it, Let it try again, Vote,
// See what's wrong, Open the app, Join for a non-member) is in three places,
// always: the thread's head, the description card's action row and the
// status card. Exactly one is the yellow primary: the description card's
// while it is on screen, else the status card's while it is, else the
// head's. A state that expects nothing keeps every button grey and the head
// draws none. After voting there is no Vote anywhere: the head says how
// they voted. A press that needs a choice first (a plan's choices, Homeroom
// bot's question) takes the viewer to where they choose from the head and
// the description card, and acts from the status card.
//
// What this pins, without a browser (tests/action-places-browser.test.js
// scrolls a real page):
//   1. For every state in EXPECTED, and Join: the main action is the card's
//      primary, the head's, and in the description card's row with the
//      buttons that belong beside it, and the three together draw exactly
//      one yellow copy for every combination of what is on screen.
//   2. States that expect nothing, and a vote once cast: no copy anywhere.
//   3. The edge: on screen at three quarters, off at a quarter.
//   4. The three places as drawn, a press that needs a choice included.
//   5. The one place that decides it, and the pages handing it to all three.
//
// Run with: node --test tests/action-places.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadTsx, renderToHtml, createElement } = require('./lib/render-tsx');
const { message } = require('./lib/platform-i18n');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const TOPIC = 'frontend/src/features/dev-board/topic';
const PLACES = `${TOPIC}/action-places.ts`;
const CARD = `${TOPIC}/status-card.tsx`;

const model = loadTsx(`${TOPIC}/status-card-model.ts`);
const places = loadTsx(PLACES);

const member = { signedIn: true, member: true };
const outsider = { signedIn: true, member: false };
const reads = { readPlan: true, readQuestion: true, seeFailed: true, seeChecks: true, tryIt: true, addDetail: true };

// One case per state in EXPECTED and per action it can expect, and Join for
// a non-member: the view that state draws, and the main action it expects.
const CASES = [
  { key: 'notStarted', id: 'next', input: { kind: 'request', row: null, can: { next: true, ownAgent: true, readPlan: true } } },
  { key: 'question', id: 'next', input: { kind: 'request', row: { stage: 'waiting_for_you', why: 'question' }, can: { next: true, readQuestion: true, readPlan: true } } },
  { key: 'plan', id: 'build', input: { kind: 'request', row: { stage: 'waiting_for_you', why: 'plan' }, can: { build: true, readPlan: true, changePlan: true } } },
  { key: 'alreadyWorks', id: 'next', input: { kind: 'request', row: { stage: 'waiting_for_you', why: 'already_works' }, can: { next: true, readPlan: true } } },
  { key: 'waiting', id: 'next', input: { kind: 'request', row: { stage: 'waiting_for_you', why: 'decide' }, can: { next: true, readPlan: true } } },
  { key: 'waitingFix', id: 'fix', input: { kind: 'change', row: null, phase: 'failed', fix: 'waiting', can: { fix: true, approve: true, askChanges: true, seeFailed: true, rerun: true } } },
  { key: 'waitingFix', id: 'tryAgain', input: { kind: 'change', row: null, phase: 'failed', fix: 'waiting', can: { tryAgain: true, approve: true, seeFailed: true } } },
  { key: 'vote', id: 'approve', input: { kind: 'change', row: null, phase: 'vote', tally: { yes: 0, needed: 2 }, waiting: 2, can: { approve: true, askChanges: true, tryIt: true, rerun: true } } },
  { key: 'stuck', id: 'seeMerge', input: { kind: 'change', row: null, phase: 'stuck', can: { seeMerge: true, openChange: true } } },
  { key: 'live', id: 'openApp', input: { kind: 'change', row: null, phase: 'live', can: { openApp: true } } },
  { key: 'stopped', id: 'next', input: { kind: 'request', row: { stage: 'stopped' }, can: { next: true, tryAgain: true, seeFailed: true, readPlan: true } } },
  { key: 'stopped', id: 'tryAgain', input: { kind: 'request', row: { stage: 'stopped' }, can: { tryAgain: true, seeFailed: true } } },
  { key: 'vote', id: 'join', input: { kind: 'change', row: null, phase: 'vote', tally: { yes: 0, needed: 2 }, viewer: outsider, can: { join: true, approve: true, tryIt: true } } },
  { key: 'plan', id: 'join', input: { kind: 'request', row: { stage: 'waiting_for_you', why: 'plan' }, viewer: outsider, can: { join: true, build: true, readPlan: true } } },
];
const viewOf = (c) => model.statusView({ viewer: member, ...c.input });

test('every state in EXPECTED (and Join) is one of the cases', () => {
  const covered = new Set(CASES.filter((c) => c.id !== 'join').map((c) => `${c.key}:${c.id}`));
  for (const [key, ids] of Object.entries(model.EXPECTED)) {
    for (const id of ids) assert.ok(covered.has(`${key}:${id}`), `${key} expects ${id}`);
  }
});

test('the main action: the card\'s primary, the head\'s, and the description card\'s row with what belongs beside it', () => {
  for (const c of CASES) {
    const view = viewOf(c);
    const at = `${c.key}/${c.id}`;
    assert.equal(view.key, c.key, `${at}: the state`);
    assert.equal(view.primary, c.id, `${at}: the card's main button`);
    assert.deepEqual(places.actionStanding(view), { kind: 'act', id: c.id }, at);
    const row = model.actionRow(view);
    assert.ok(row, `${at}: the description card has a row`);
    assert.equal(row.actions[0].id, c.id, `${at}: the main action leads the row`);
    const beside = c.id === 'approve' ? ['askChanges', 'takeBack', 'tryIt'] : (model.ROW_COMPANIONS[c.id] || []);
    for (const a of row.actions.slice(1)) assert.ok(beside.includes(a.id), `${at}: ${a.id} belongs beside it`);
    for (const id of beside) {
      if (view.actions.some((a) => a.id === id) && id !== 'takeBack' && !(c.id === 'join' && !model.VOTE_ROW_ACTIONS.has(id) && row.facts.length)) {
        assert.ok(row.actions.some((a) => a.id === id), `${at}: ${id}, which the card offers, is beside it`);
      }
    }
  }
  assert.deepEqual(model.ROW_COMPANIONS, { next: ['readQuestion', 'readPlan'], build: ['readPlan', 'changePlan'], fix: ['seeFailed'], tryAgain: ['seeFailed'], join: ['tryIt', 'readPlan'] });
  // The card's buttons that stay only in the card.
  const fix = model.actionRow(viewOf(CASES.find((c) => c.id === 'fix')));
  assert.deepEqual(fix.actions.map((a) => a.id), ['fix', 'seeFailed'], 'not the vote or the tests\' own presses');
  const vote = model.actionRow(viewOf(CASES.find((c) => c.id === 'approve')));
  assert.deepEqual(vote.actions.map((a) => a.id), ['approve', 'askChanges', 'tryIt'], 'the vote\'s own row');
  assert.ok(vote.facts.length, 'which says where the vote stands');
});

test('exactly one yellow copy across the three places, for every state in EXPECTED and every combination of what is on screen', () => {
  const { primaryPlace, placeActions, actionStanding } = places;
  const states = [true, false, null];
  for (const c of CASES) {
    const view = viewOf(c);
    const row = model.actionRow(view);
    for (const description of states) {
      for (const card of states) {
        const p = { standing: actionStanding(view), place: primaryPlace({ description, card }) };
        const head = p.place === 'head' ? 1 : 0;
        const inRow = placeActions(row.actions, p, 'description').filter((a) => a.primary);
        const inCard = placeActions(view.actions, p, 'card').filter((a) => a.primary);
        const at = `${c.key}/${c.id} (description ${description}, card ${card})`;
        assert.equal(head + inRow.length + inCard.length, 1, `${at}: one yellow copy`);
        for (const a of [...inRow, ...inCard]) assert.equal(a.id, c.id, `${at}: the yellow one is the main action`);
        // Every copy is drawn, only its colour changes; the order stays.
        assert.deepEqual(placeActions(row.actions, p, 'description').map((a) => a.id), row.actions.map((a) => a.id));
        assert.deepEqual(placeActions(view.actions, p, 'card').map((a) => a.id), view.actions.map((a) => a.id));
      }
    }
  }
  // The named cases.
  assert.equal(primaryPlace({ description: true, card: true }), 'description', 'both on screen: the description card\'s');
  assert.equal(primaryPlace({ description: false, card: true }), 'card', 'scrolled to the chat card');
  assert.equal(primaryPlace({ description: false, card: false }), 'head', 'the middle of a long discussion');
  assert.equal(primaryPlace({ description: null, card: null }), 'head', 'not read yet: the head, which is always on screen');
});

test('a state that expects nothing, and a thing already done: no copy of it anywhere', () => {
  const { actionStanding, placeActions } = places;
  const quiet = [
    model.statusView({ kind: 'request', row: { stage: 'building' }, viewer: member, can: { stop: true, watch: true, readPlan: true } }),
    model.statusView({ kind: 'request', row: { stage: 'planning' }, viewer: member, can: { stop: true, addDetail: true } }),
    // The vote open while its tests run: it asks nothing of anyone yet.
    model.statusView({ kind: 'change', row: null, phase: 'testing', viewer: member, can: { approve: true, askChanges: true, tryIt: true, seeChecks: true } }),
    // Its tests failed, for someone who can neither fix them nor let the bot try again.
    model.statusView({ kind: 'change', row: null, phase: 'failed', fix: 'waiting', viewer: member, can: { approve: true, seeFailed: true } }),
    model.statusView({ kind: 'change', row: null, phase: 'approved', viewer: member, can: { tryIt: true, rerun: true } }),
    model.statusView({ kind: 'request', row: null, closed: true, viewer: member, can: { next: true } }),
    model.statusView({ kind: 'change', row: null, phase: 'vote', viewer: { signedIn: false, member: null }, can: { approve: true } }),
  ];
  for (const view of quiet) {
    assert.equal(view.primary, null, view.key);
    assert.equal(actionStanding(view), null, `${view.key}: nothing of the three`);
    assert.deepEqual(placeActions(view.actions, { standing: null, place: 'head' }, 'card'), view.actions, `${view.key}: every button as it was`);
    assert.ok(view.actions.every((a) => !a.primary), `${view.key}: all grey`);
  }
  // Pressed Build it: the plan is being built, and Build it is gone from everywhere.
  const built = model.statusView({ kind: 'request', row: { stage: 'building' }, viewer: member, can: { build: false, readPlan: true } });
  assert.ok(!built.actions.some((a) => a.id === 'build'));
  // Voted: no Vote anywhere, Take back my vote and Try it in both cards, and the head says how.
  const can = { approve: true, askChanges: true, tryIt: true, takeBack: true };
  for (const side of ['yes', 'no']) {
    const v = model.statusView({ kind: 'change', row: null, phase: 'vote', tally: { yes: 1, needed: 2 }, waiting: 1, myVote: side, viewer: member, can });
    assert.deepEqual(actionStanding(v), { kind: 'voted', mine: side });
    assert.ok(!v.actions.some((a) => a.id === 'approve' || a.id === 'askChanges'), 'no Vote in the card');
    assert.deepEqual(model.actionRow(v).actions.map((a) => a.id), ['takeBack', 'tryIt']);
    assert.ok(v.actions.every((a) => !a.primary), 'nothing yellow');
  }
  // Voted while the tests run, or with nothing to take back from here: as before.
  assert.equal(actionStanding(model.statusView({ kind: 'change', row: null, phase: 'testing', myVote: 'yes', viewer: member, can })), null);
  assert.equal(actionStanding(model.statusView({ kind: 'change', row: null, phase: 'vote', myVote: 'yes', viewer: member, can: { tryIt: true } })), null);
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
  assert.equal(nextSeen(null, 0.5), true, 'the first reading splits at half');
  assert.equal(nextSeen(null, 0.49), false);
  assert.equal(nextSeen(true, 0.5), true, 'on screen until under a quarter shows');
  assert.equal(nextSeen(true, 0.26), true);
  assert.equal(nextSeen(true, 0.25), false);
  assert.equal(nextSeen(false, 0.5), false, 'off screen until three quarters show');
  assert.equal(nextSeen(false, 0.74), false);
  assert.equal(nextSeen(false, 0.75), true);
  for (const start of [true, false]) {
    let seen = start;
    for (const ratio of [0.5, 0.45, 0.55, 0.5, 0.3, 0.7, 0.5]) seen = nextSeen(seen, ratio);
    assert.equal(seen, start, `resting at the edge from ${start ? 'on' : 'off'} screen`);
  }
});

test('the head: the main action itself (yellow or grey), "You voted yes" once voted, nothing when nothing is expected', () => {
  const card = loadTsx(CARD);
  const anchor = { current: null };
  const head = (buttons, p) => renderToHtml(createElement(card.StatusHead, { buttons, places: { anchor, ...p } }));
  const approve = {
    label: 'Vote',
    short: message('project:card.vote.face.vote'),
    render: (cls, words) => createElement('button', { type: 'button', className: cls, 'data-vote-face': 'yes' }, words || 'Vote'),
  };
  const vote = { kind: 'act', id: 'approve' };
  assert.equal(head({ approve }, { standing: vote, place: 'head' }), `<span class="contents" data-head-act="approve" data-head-act-primary=""><button type="button" class="dev-status-jump dev-status-head-act" data-vote-face="yes">${message('project:card.vote.face.vote')}</button></span>`);
  assert.equal(head({ approve }, { standing: vote, place: 'card' }), `<span class="contents" data-head-act="approve"><button type="button" class="dev-status-jump dev-status-head-act dev-status-head-act-quiet" data-vote-face="yes">${message('project:card.vote.face.vote')}</button></span>`);
  // Any other main action: the page's own press, in its shorter words.
  const build = { label: 'Build it', act: 'buildPlan', run() {} };
  assert.equal(head({ build }, { standing: { kind: 'act', id: 'build' }, place: 'head' }),
    '<button type="button" class="dev-status-jump dev-status-head-act" data-act="buildPlan" data-head-act="build" data-head-act-primary=""><span class="dev-status-jump-words">Build it</span></button>');
  const next = { label: 'Work on this with Homeroom bot', short: 'Work on it', href: '#somewhere' };
  assert.equal(head({ next }, { standing: { kind: 'act', id: 'next' }, place: 'description' }),
    '<a class="dev-status-jump dev-status-head-act dev-status-head-act-quiet" href="#somewhere" data-head-act="next"><span class="dev-status-jump-words">Work on it</span></a>');
  // A press that needs a choice first: the head takes the viewer there instead.
  const choosing = { label: 'Build with these', run() {}, choose() {} };
  const jump = head({ build: choosing }, { standing: { kind: 'act', id: 'build' }, place: 'head' });
  const where = message('project:topic.status.shortcut', { action: 'Build with these' });
  assert.match(jump, new RegExp(`^<button type="button" class="dev-status-jump dev-status-head-act" title="${where}" aria-label="${where}" data-status-choose="" data-head-act="build" data-head-act-primary=""><span class="dev-status-jump-words">Build with these</span><svg`));
  assert.equal(where, 'Go to Build with these below');
  // Voted: a check and how they voted, no button.
  const yes = head({ approve }, { standing: { kind: 'voted', mine: 'yes' }, place: 'head' });
  assert.match(yes, new RegExp(`^<span class="dev-status-head-voted" data-head-voted="yes" title="${message('project:topic.status.head.votedYes')}"><svg[^>]*class="[^"]*dev-status-head-voted-check`));
  assert.match(yes, new RegExp(`<span class="dev-status-head-voted-words">${message('project:topic.status.head.votedYes')}</span></span>$`));
  assert.match(head({}, { standing: { kind: 'voted', mine: 'no' }, place: 'head' }), new RegExp(message('project:topic.status.head.votedNo')));
  assert.equal(message('project:topic.status.head.votedYes'), 'You voted yes');
  assert.equal(message('project:topic.status.head.votedNo'), 'You voted no');
  // Nothing expected: nothing in the head.
  assert.equal(head({ approve }, { standing: null, place: 'head' }), '');
});

test('the two cards: every copy drawn, yellow only where the rule says; a choice taken where it is made; after voting Take back my vote', () => {
  const card = loadTsx(CARD);
  const anchor = { current: null };
  const press = (label) => ({ label, run() {} });
  const buttons = {
    approve: press('Vote'), askChanges: press('Ask for changes'), takeBack: press('Take back my vote'), tryIt: press('Try it'),
    rerun: press('Run the checks again'), readPlan: press('Read plan'), changePlan: press('Give input on the plan'),
    build: { label: 'Build with these', run() {}, choose() {} }, fix: press('Fix it'), seeFailed: press('See what failed'),
  };
  const acts = (html, attr) => [...html.matchAll(new RegExp(`<button[^>]*class="([^"]+)"[^>]*${attr}="([a-zA-Z]+)"([^>]*)>`, 'g'))]
    .map((m) => `${m[3].includes(`${attr.replace('-act', '-primary')}=""`) ? '*' : ''}${m[2]}:${m[1]}`);
  const row = (view, p) => renderToHtml(createElement(card.StatusVoteRow, { view, buttons, places: p && { anchor, ...p } }));
  const status = (view, p) => renderToHtml(createElement(card.StatusCard, { view, buttons, places: p && { anchor, ...p } }));

  const vote = viewOf(CASES.find((c) => c.id === 'approve'));
  for (const place of ['head', 'description', 'card']) {
    const p = { standing: { kind: 'act', id: 'approve' }, place };
    const r = row(vote, p);
    assert.match(r, /^<div class="contents" data-status-vote-slot=""><div class="dev-status-vote" data-status-vote="vote" role="group"/, `${place}: always drawn, even before any layout is read`);
    assert.deepEqual(acts(r, 'data-status-vote-act'), [place === 'description' ? '*approve:dev-request-primary' : 'approve:gc-vote-btn', 'askChanges:gc-vote-btn', 'tryIt:gc-vote-btn']);
    const c = status(vote, p);
    assert.equal(acts(c, 'data-status-act')[0], place === 'card' ? '*approve:dev-request-primary' : 'approve:gc-vote-btn');
    assert.equal((c.match(/data-status-primary=""/g) || []).length, place === 'card' ? 1 : 0);
  }
  // Fix it: its row is Fix it and See what failed, and no words (where the
  // thread stands is said once, by the status card).
  const fix = viewOf(CASES.find((c) => c.id === 'fix'));
  const fr = row(fix, { standing: { kind: 'act', id: 'fix' }, place: 'description' });
  assert.deepEqual(acts(fr, 'data-status-vote-act'), ['*fix:dev-request-primary', 'seeFailed:gc-vote-btn']);
  assert.match(fr, new RegExp(`aria-label="${message('project:topic.status.actions')}"><div class="dev-status-acts dev-status-vote-acts">`));
  assert.doesNotMatch(fr, /data-status-vote-line/);
  // A plan whose choices are picked in its card: the row's copy takes the
  // viewer there; the status card's builds.
  const plan = viewOf(CASES.find((c) => c.key === 'plan' && c.id === 'build'));
  const pr = row(plan, { standing: { kind: 'act', id: 'build' }, place: 'description' });
  assert.match(pr, /<button type="button" class="dev-request-primary" title="Go to Build with these below" aria-label="Go to Build with these below" data-status-choose="" data-status-vote-act="build" data-status-vote-primary=""><span class="dev-status-jump-words">Build with these<\/span><svg/);
  const pc = status(plan, { standing: { kind: 'act', id: 'build' }, place: 'description' });
  assert.match(pc, /<button type="button" class="gc-vote-btn" data-status-act="build">Build with these<\/button>/);
  assert.doesNotMatch(pc, /data-status-choose/, 'the card acts');
  // Voted: both cards offer Take back my vote and Try it, and the row says the count.
  const v = model.statusView({ kind: 'change', row: null, phase: 'vote', tally: { yes: 1, needed: 2 }, waiting: 1, myVote: 'yes', viewer: member, can: { approve: true, askChanges: true, tryIt: true, takeBack: true } });
  const vr = row(v, { standing: { kind: 'voted', mine: 'yes' }, place: 'head' });
  assert.deepEqual(acts(vr, 'data-status-vote-act'), ['takeBack:gc-vote-btn', 'tryIt:gc-vote-btn']);
  assert.match(vr, /<p class="dev-status-vote-line" data-status-vote-line="">1 of 2 yes · 1 waiting · You voted yes<\/p>/);
  assert.doesNotMatch(vr + status(v, { standing: { kind: 'voted', mine: 'yes' }, place: 'head' }), /act="approve"|data-status-primary|data-status-vote-primary/, 'no Vote anywhere');
  // Nothing expected (a vote open while its tests run): the row waits for the layout, as #7686 drew it.
  const testing = model.statusView({ kind: 'change', row: null, phase: 'testing', viewer: member, can: { approve: true, tryIt: true } });
  assert.equal(row(testing, { standing: null, place: 'head' }), '<div class="contents" data-status-vote-slot=""></div>');
  // No places handed in: the card as it was.
  assert.match(status(vote), /<button type="button" class="dev-request-primary" data-status-act="approve" data-status-primary="">Vote<\/button>/);
});

test('one place decides it, read before paint, on scroll and on resize; the pages hand it to all three', () => {
  const src = read(PLACES);
  assert.match(src, /export function useActionPlaces\(/);
  assert.match(src, /useLayoutEffect\(\(\) => \{/, 'read after every commit, before the browser paints: the first frame has its one yellow copy');
  assert.match(src, /scroller\.addEventListener\('scroll', update, \{ passive: true \}\);/, 'follows scrolling');
  assert.match(src, /window\.addEventListener\('resize', update\);/, 'and the window\'s size');
  assert.match(src, /new ResizeObserver\(\(\) => update\(\)\)/, 'and the size of the scroller, its parts, the head and the reply box');
  assert.match(src, /flushSync\(\(\) => setPlace\(next\)\)/, 'a swap lands in the frame that caused it');
  assert.match(src, /document\.getElementById\('platform-tabs'\)/, 'not under a phone\'s tab bar');
  assert.match(src, /':scope > \.dev-request-sheet > \.dev-request-bar \.messages-thread-header'/, 'not under the pinned head');
  assert.match(src, /':scope > \.dev-request-sheet > :is\(\.messages-composer, \.platform-safe-bar\)'/, 'not behind the reply box');
  assert.equal(places.descriptionCopy('build'), '[data-status-vote-act="build"]');
  assert.equal(places.cardCopy('fix'), '#gc-thread-status [data-status-act="fix"]');

  const cardSrc = read(CARD);
  assert.match(cardSrc, /const shown = placeActions\(view\.actions, places, 'card'\)\.filter/, 'the status card reads it');
  assert.match(cardSrc, /const shown = row \? placeActions\(row\.actions, places, 'description'\)\.filter/, 'the description card reads it');
  assert.match(cardSrc, /<Act id=\{standing\.id\} primary=\{places\.place === 'head'\} b=\{b\} place="head" \/>/, 'the head reads it');
  for (const file of ['request-head.tsx', 'change-head.tsx']) {
    const head = read(`${TOPIC}/${file}`);
    assert.equal((head.match(/useActionPlaces\(/g) || []).length, 1, `${file}: asked once`);
    assert.match(head, /const places = useActionPlaces\(status\);/, file);
    assert.match(head, /<StatusHead buttons=\{buttons\} places=\{places\} \/>/, `${file}: the head`);
    assert.match(head, /<StatusCard view=\{status\} buttons=\{buttons\} places=\{places\}/, `${file}: the status card`);
    assert.match(head, /<StatusVoteRow view=\{status\} buttons=\{buttons\} places=\{places\} \/>/, `${file}: the description card`);
  }
  // The two presses that need a choice first, on a request's page.
  const request = read(`${TOPIC}/request-head.tsx`);
  assert.match(request, /const choose = planCtl\.plan\?\.choices\?\.length \? \(from: HTMLElement\) => \{[\s\S]{0,260}if \(!plan \|\| !bringIntoThread\(plan, 'start'\)\) \{ goToStatus\(from, 'build'\); return; \}/, 'a plan with choices: to the plan');
  // The jumps move the thread's own scroller only, never the frame round the page.
  const jump = cardSrc.slice(cardSrc.indexOf('export function bringIntoThread'), cardSrc.indexOf('// ── The vote at the foot of the description card'));
  assert.match(jump, /scroller\.scrollBy\(\{ top: by,/);
  assert.doesNotMatch(jump, /scrollIntoView/);
  assert.match(request, /choose: act\?\.fn === 'answerBotOnRequest' \? \(from: HTMLElement\) => \{\s+if \(question && \(window as any\)\.GroupChat\?\.revealInThread\) \(window as any\)\.GroupChat\.revealInThread\(appSlug, question\);/, 'Homeroom bot\'s question: to the question');
  const css = read('public/css/app.css');
  assert.match(css, /\.dev-status-head-act\.dev-status-head-act-quiet \{ background: var\(--bg-tertiary\); color: var\(--text-primary\); box-shadow: none; \}/, 'the grey head copy is the cards\' grey pill');
  assert.match(css, /\.dev-status-head-voted \{\s+flex: 0 1 auto; align-self: center; min-width: 0; max-width: 42%;/);
});
