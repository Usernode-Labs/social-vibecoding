'use strict';

// 10 Dec 2026: a wait that asks its requester only for answers is said as one
// on every surface, never as a plan to approve.
//
// #7617 made a complicated change whose requester already said Build it (on
// the plan card in their private thread with Homeroom bot) wait for the
// answers to its choices alone. Its stored row keeps `why: 'plan'` on
// purpose: the plan card's Build with these, Build it on the request and the
// bot's own reading of the wait all hang off it (bot-cards.js, botWorkOf,
// the Needs you feed's questions, which are the bot's question posts). The
// server says what it asks in the row's own words: "Waiting for your answer"
// (work-state.js stagePhrase, asks.plan.choices). But every surface that
// read the `why` code instead of those words still said there was a plan to
// approve: the Homeroom bot tab's pill "Review plan", the Workshop list's
// pill and its "1 plan" tally, the status card's plan state ("The plan is
// ready. It is built once a member presses Build it."), the "How it got
// here" timeline's note, and the bell's "Plan to approve". On a fresh
// staging copy the seeded wait (#9123) has no plan written at all.
//
// A plan that waits for Build it (with or without choices of its own) keeps
// its plan wording everywhere, and a question keeps its own.

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadTsx } = require('./lib/render-tsx');
const { message } = require('./lib/platform-i18n');
const { storedRow } = require('./lib/stored-row');
const { loadAppView, plain } = require('./lib/app-view-vm');
const workState = require('../src/services/work-state');
const table = require('../src/services/work-stages.json');

globalThis.window = globalThis.window || {
  App: { user: { id: 42, username: 'ada' } },
  location: { search: '', hash: '' },
  addEventListener() {}, removeEventListener() {}, dispatchEvent() {},
  matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
  requestAnimationFrame: (fn) => fn(),
  setTimeout, clearTimeout, setInterval, clearInterval,
};

const STATE = loadTsx('frontend/src/lib/work-state.ts');
const MODEL = loadTsx('frontend/src/features/ai/model.ts');
const LINES = loadTsx('frontend/src/features/ai/lines.ts');
const STATUS = loadTsx('frontend/src/features/dev-board/topic/status-card-model.ts');
const CARD = loadTsx('frontend/src/features/dev-board/topic/card-model.ts');
const LIST = loadTsx('frontend/src/features/dev-board/list/model.ts');
const TASKS = loadTsx('frontend/src/features/dev-board/list/task-model.ts');

const AT = '2026-12-10T10:00:00Z';
const asks = (plan) => ({ question: null, plan, closeVote: null, draft: null, offers: [], reports: 0 });
const waiting = (why, plan, viewer) => storedRow({ stage: 'waiting_for_you', why, whoseMove: 'requester', since: AT, asks: asks(plan) }, viewer);

// The three waits, as the server stores and sends them (requestStandingOf).
const choicesOnly = (viewer) => waiting('plan', { version: 1, sessionId: 9, at: AT, waitingGo: true, choices: true }, viewer);
const planWaits = (viewer) => waiting('plan', { version: 1, sessionId: 9, at: AT, waitingGo: true }, viewer);
const question = (viewer) => storedRow({
  stage: 'waiting_for_you', why: 'question', whoseMove: 'requester', since: AT,
  asks: { ...asks(null), question: { messageId: 77, at: AT } },
}, viewer);

const work = (row) => STATE.normalizeWorkState(row);
const app = { slug: 'bake-sale', name: 'Bake sale' };
const thread = (row, over = {}) => ({
  threadId: 1, number: 9123, kind: 'work', title: 'A sign-up sheet', app, change: null, href: '#app/bake-sale/dev/issues/9123',
  group: 'needs', work: work(row), at: AT, ...over,
});
const needsRow = (row) => MODEL.needsYou([], { private: [], needs: [thread(row)], next: [], waiting: [], live: [] })[0];

test('the server words a choices-only wait as a question, and rings it as one', () => {
  const words = choicesOnly().words;
  assert.deepEqual([words.stage.id, words.stageOthers.id], ['core:work.why.question', 'core:work.whyOthers.question']);
  assert.equal(message(words.stage.id), 'Waiting for your answer');
  assert.equal(message(words.stageOthers.id), 'Waiting for an answer');
  // The bell: "Question for you", never "Plan to approve" for a plan they said Build it to.
  const stored = (plan) => ({ stage: 'waiting_for_you', why: 'plan', standing: { asks: asks(plan) } });
  assert.equal(workState.bellSaid('needs_you', stored({ waitingGo: true, choices: true })), 'question');
  assert.equal(workState.bellSaid('needs_you', stored({ waitingGo: true })), 'plan', 'a plan waiting for Build it still says so');
  assert.equal(workState.bellSaid('needs_you', { stage: 'waiting_for_you', why: 'question' }), 'question');
});

test('the client reads what the wait asks off the server\'s words', () => {
  assert.equal(STATE.waitsForChoices(work(choicesOnly())), true);
  assert.equal(STATE.waitsForChoices(work(choicesOnly({ mine: false, viewerId: 5 }))), true, 'as anyone else reads it too');
  assert.equal(STATE.waitsForPlan(work(choicesOnly())), false);
  assert.equal(STATE.waitsForAnswer(work(choicesOnly())), true);

  assert.equal(STATE.waitsForPlan(work(planWaits())), true);
  assert.equal(STATE.waitsForChoices(work(planWaits())), false);
  assert.equal(STATE.waitsForAnswer(work(planWaits())), false);

  assert.equal(STATE.waitsForAnswer(work(question())), true);
  assert.equal(STATE.waitsForChoices(work(question())), false);
  // An older payload with no words keeps reading its code.
  assert.equal(STATE.waitsForPlan({ stage: 'waiting_for_you', why: 'plan' }), true);
});

test('the Homeroom bot tab\'s Needs you row: Needs reply and the answer, not Review plan', () => {
  const row = needsRow(choicesOnly());
  assert.equal(row.pill.id, 'messages:ai.pill.answer');
  assert.equal(message(row.pill.id), 'Needs reply');
  assert.equal(LINES.verbOf(row.pill), 'messages:ai.pill.reply', 'the three bands\' verb is Reply');
  assert.equal(row.why.id, 'core:work.why.question');
  assert.equal(row.sub.nested.stage.id, 'core:work.why.question');
  // One row, both lists (the Workshop's All items reads the same facts): it waits for an answer.
  const task = LINES.needTask(row);
  assert.equal(task.waitsFor, 'question');
  assert.notEqual(task.asks, 'plan');

  const plan = needsRow(planWaits());
  assert.equal(plan.pill.id, 'messages:ai.pill.buildIt', 'a plan waiting for Build it is still Review plan');
  assert.equal(LINES.needTask(plan).waitsFor, 'plan');
});

test('#7928: a bot question from the work list says Waiting for your answer and Needs reply, and dedupes with the feed card', () => {
  const row = needsRow(question());
  assert.equal(row.key, 'question:1');
  assert.equal(row.pill.id, 'messages:ai.pill.answer');
  assert.equal(message(row.pill.id), 'Needs reply');
  assert.equal(row.why.id, 'core:work.why.question');
  assert.equal(message(row.why.id), 'Waiting for your answer');
  // With the feed's question card for the same request, the work row is folded away.
  const feed = [{ kind: 'question', id: 77, number: 9123, title: 'A sign-up sheet', app, request: { number: 9123, title: 'A sign-up sheet' } }];
  const rows = MODEL.needsYou(feed, { private: [], needs: [thread(question())], next: [], waiting: [], live: [] });
  assert.deepEqual(rows.map((r) => r.key), ['need:question:77'], 'once, as the feed card');
});

test('a choices-only wait somebody else answers: their answer, not the plan\'s OK', () => {
  const t = thread(choicesOnly({ mine: false, viewerId: 5 }), { group: 'waiting', who: 'maya', whoYou: false });
  const facts = MODEL.threadTask(t);
  assert.equal(facts.stage, 'answer');
  assert.equal(facts.waitsFor, 'question');
  assert.equal(MODEL.threadTask(thread(planWaits({ mine: false, viewerId: 5 }), { group: 'waiting', who: 'maya' })).waitsFor, 'plan');
});

test('the status card is the question state, its Build with these the answer', () => {
  const view = (row, can) => STATUS.statusView({
    kind: 'request', row: work(row), yours: true, viewer: { signedIn: true, member: true }, can,
  });
  const can = { build: true, readPlan: true, changePlan: true };
  const asked = view(choicesOnly(), can);
  assert.equal(asked.key, 'question');
  assert.equal(asked.icon, 'asks');
  assert.deepEqual(asked.title, { id: 'core:work.why.question' });
  assert.deepEqual(asked.sentence, { id: 'project:topic.rail.note.question' });
  assert.notEqual(message(asked.sentence.id), message('project:topic.rail.note.plan'));
  // Its answers are picked in the plan's card; Build with these sends them,
  // and the plan can still be changed, as its card offers.
  assert.deepEqual(asked.actions.map((a) => a.id), ['build', 'readPlan', 'changePlan']);
  assert.equal(asked.primary, 'build');

  const plan = view(planWaits(), can);
  assert.equal(plan.key, 'plan');
  assert.deepEqual(plan.title, { id: 'core:work.why.plan' });
  assert.equal(plan.primary, 'build');

  // A question of the bot's beside a plan that still waits (#6219) is answered in the replies, as before.
  const q = view(question(), { ...can, next: true, readQuestion: true });
  assert.equal(q.key, 'question');
  assert.deepEqual(q.actions.map((a) => a.id), ['next', 'readQuestion', 'readPlan']);
});

test('"How it got here" says the question, not that the plan is ready', () => {
  assert.deepEqual(CARD.stageNote(work(choicesOnly())), { id: 'project:topic.rail.note.question' });
  assert.deepEqual(CARD.stageNote(work(planWaits())), { id: 'project:topic.rail.note.plan' });
  assert.deepEqual(CARD.stageNote(work(question())), { id: 'project:topic.rail.note.question' });
});

test('the Workshop list: a request of yours waiting for its answers is a reply, not a plan', () => {
  const AppView = loadAppView();
  const issue = (standing) => ({
    number: 9123, title: 'A sign-up sheet', state: 'open', user: 'pat', created_by_username: 'pat', labels: [],
    createdAt: AT, updatedAt: AT, standing: { ...standing, mine: false },
  });
  assert.deepEqual(plain(AppView._workshopBrief('issue', issue(choicesOnly()), null).waits), { why: 'question', who: 'pat' });
  assert.deepEqual(plain(AppView._workshopBrief('issue', issue(planWaits()), null).waits), { why: 'plan', who: 'pat' });
  // The classic script's copy of the question's words is the table's.
  assert.deepEqual(plain(AppView.STANDING_ANSWER_IDS), [table.whys.question.phrase, table.whys.question.phraseOthers]);

  // Its row in Needs you, and the card's tally: a reply, not "1 plan".
  const tally = LIST.needsTally([{ key: 'issue:9123', end: { kind: 'yours', why: 'question' } }]);
  assert.deepEqual([tally.plans, tally.other], [0, 1]);
  assert.equal(TASKS.glyphOf({ stage: 'answer', yours: true, yourMove: true, waitsFor: 'question' }, 'request'), 'chat');
  const { yoursPill } = loadTsx('frontend/src/features/dev-board/list/board-list.tsx');
  assert.equal(yoursPill('question'), 'messages:ai.pill.reply');
  assert.equal(yoursPill('plan'), 'messages:ai.pill.buildIt', 'a plan waiting for Build it is still Review plan');
});

test('the request\'s track tells anyone else it has a question for them, not a plan to say Build it to', () => {
  const { trackLine } = loadTsx('frontend/src/features/messages/bot-track.tsx');
  const track = (row) => ({ work: work(row), waitingFor: 'maya', busy: false });
  assert.equal(trackLine(track(choicesOnly({ mine: false, viewerId: 5 }))), message('messages:bot.track.line.waiting.questionNamed', { username: 'maya' }));
  assert.equal(trackLine(track(planWaits({ mine: false, viewerId: 5 }))), message('messages:bot.track.line.waiting.planNamed', { username: 'maya' }));
});
