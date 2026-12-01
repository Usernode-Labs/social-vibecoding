'use strict';

// 1 Dec 2026 (the decision sits at the foot): a thread's decision sits at
// the foot of its card. Homeroom bot's overlap note (#6211: another request
// changes the same part of the app, this one is part of it, or it asks for
// the same thing) asked its question only in the replies, and nothing at the
// request's foot said the bot was asking. The foot now asks it in a row of
// its own, with the note's own choices one press away (request-ask.tsx), and
// the note in the replies points there instead of repeating the buttons.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadTsx, renderComponent } = require('./lib/render-tsx');
const { message } = require('./lib/platform-i18n');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const ASK = 'frontend/src/features/dev-board/topic/request-ask.tsx';
const MODEL = 'frontend/src/features/dev-board/topic/request-model.ts';

const cards = require('../src/services/bot-cards');

test('an overlap note\'s offer names the other request and what the read found', () => {
  const meta = cards.withThreadCard({}, {
    id: 41, kind: 'overlap', user_id: 7,
    args: { issueNumber: 9115, other: 9114, overlap: 'part_of', why: 'Both move news.' },
  });
  assert.deepEqual(meta.homeroomBot.offer, { id: 41, kind: 'overlap', status: 'open', forUserId: 7, other: 9114, overlap: 'part_of' });
  assert.deepEqual(meta.homeroomBot.actions.map((a) => a.id), ['yes', 'first', 'no']);
  // A kind the read does not know, or no other request, is left out.
  const odd = cards.withThreadCard({}, { id: 42, kind: 'overlap', user_id: 7, args: { other: 'x', overlap: 'twins' } });
  assert.equal(odd.homeroomBot.offer.other, undefined);
  assert.equal(odd.homeroomBot.offer.overlap, undefined);
  // Other offers carry nothing new.
  const close = cards.withThreadCard({}, { id: 43, kind: 'close_request', user_id: 7, args: { other: 9114 } });
  assert.equal(close.homeroomBot.offer.other, undefined);
  // The thread's view hands both to the page, from the overlap's offer alone.
  const chat = read('public/js/group-chat.js');
  assert.match(chat, /\.\.\.\(bot\.offer\.kind === 'overlap' && Number\.isSafeInteger\(Number\(bot\.offer\.other\)\) && Number\(bot\.offer\.other\) > 0\s+\? \{ other: Number\(bot\.offer\.other\) \} : \{\}\),/);
  assert.match(chat, /\.\.\.\(bot\.offer\.kind === 'overlap' && \['duplicate', 'part_of', 'overlaps'\]\.includes\(bot\.offer\.overlap\)\s+\? \{ overlap: bot\.offer\.overlap \} : \{\}\),/);
  // The staging note the before & after shots open carries them too.
  assert.match(read('src/db/migrate.js'), /offer: \{ id: Number\(card\.id\), kind: 'overlap', status: 'open', forUserId: member, other: bigger, overlap: 'part_of' \},/);
});

test('the request\'s stream says which overlap note still asks the reader', () => {
  const { requestAsk } = loadTsx(MODEL);
  const offer = (over = {}) => ({
    status: 'open', forMe: true, kind: 'overlap', id: 41, other: 9114, overlap: 'part_of',
    actions: [{ id: 'yes', label: 'Fold it into #9114', primary: true }, { id: 'first', label: 'Build this one first', primary: false }, { id: 'no', label: 'Keep separate', primary: false }],
    ...over,
  });
  const row = (id, botOffer) => ({ id, kind: 'message', username: 'homeroom_bot', time: '', botOffer });
  assert.deepEqual(requestAsk([row(5, offer())]), {
    messageId: 5, offerId: 41, overlap: 'part_of', other: 9114,
    actions: [{ id: 'yes', label: 'Fold it into #9114', primary: true }, { id: 'first', label: 'Build this one first', primary: false }, { id: 'no', label: 'Keep separate', primary: false }],
  });
  // The newest one asking wins.
  assert.equal(requestAsk([row(5, offer()), row(9, offer({ id: 44 }))]).messageId, 9);
  // Not the reader's, decided, not an overlap, or with nothing to press: no question.
  assert.equal(requestAsk([row(5, offer({ forMe: false }))]), null);
  assert.equal(requestAsk([row(5, offer({ status: 'done' }))]), null);
  assert.equal(requestAsk([row(5, offer({ kind: 'close_request' }))]), null);
  assert.equal(requestAsk([row(5, offer({ actions: [] }))]), null);
  assert.equal(requestAsk([row(null, offer())]), null);
  // A note written before it named the other request is still asked, plainly.
  assert.deepEqual(requestAsk([row(5, offer({ other: undefined, overlap: undefined }))]).other, null);
  // The stream publishes it with the specs, and only when it moved.
  const src = read(MODEL);
  assert.match(src, /const ask = requestAsk\(rows\);/);
  assert.match(src, /&& sameAsk\(prev\.ask, ask\);\s+if \(!same\) requestThreadStore\.set\(\{ number, specs, ask \}\);/);
});

test('the foot asks the question in its own words, and Choose opens the note\'s own choices', () => {
  const { askQuestion } = loadTsx(ASK);
  assert.deepEqual(askQuestion({ overlap: 'overlaps', other: 6277 }), { id: 'project:topic.card.foot.ask.overlaps', values: { other: '6277' } });
  assert.deepEqual(askQuestion({ overlap: 'part_of', other: 9114 }), { id: 'project:topic.card.foot.ask.partOf', values: { other: '9114' } });
  assert.deepEqual(askQuestion({ overlap: 'duplicate', other: 12 }), { id: 'project:topic.card.foot.ask.duplicate', values: { other: '12' } });
  assert.deepEqual(askQuestion({ overlap: null, other: null }), { id: 'project:topic.card.foot.ask.unnamed' });
  assert.equal(message('project:topic.card.foot.ask.overlaps', { other: '6277' }), 'Request #6277 changes the same part of the app. Which should be built first?');
  assert.equal(message('project:topic.card.foot.ask.partOf', { other: '9114' }), 'This looks like part of request #9114. Should it be built with it?');
  assert.equal(message('project:topic.card.foot.ask.choose'), 'Choose');

  const ask = {
    messageId: 5, offerId: 41, overlap: 'part_of', other: 9114,
    actions: [{ id: 'yes', label: 'Fold it into #9114', primary: true }, { id: 'no', label: 'Keep separate', primary: false }],
  };
  const html = renderComponent(ASK, 'FootAsk', { ask });
  const words = message('project:topic.card.foot.ask.partOf', { other: '9114' });
  assert.match(html, new RegExp(`^<div class="dev-thread-foot-ask" data-thread-foot-ask="5" role="group" aria-label="${words.replace(/[.?]/g, '\\$&')}"><p class="dev-thread-foot-q">`));
  assert.match(html, /<button type="button" class="gc-vote-btn" data-thread-foot-ask-choose="">Choose<\/button><\/div>$/);
  assert.doesNotMatch(html, /data-thread-foot-ask-choice/, 'the choices wait for Choose');
  // A choice is the note's own tap, so it records itself where it always did.
  const src = read(ASK);
  assert.match(src, /chat\?\.decideBotOffer\?\.\(ask\.messageId, choice, undefined, ask\.offerId \?\? undefined\)/);
  assert.match(src, /data-thread-foot-ask-choice=\{a\.id\}/);
  assert.match(src, /carryAsk\(ask\.messageId\);\s+return \(\) => carryAsk\(null\);/);

  // The foot draws the row above the claim's lapse, while the request is open.
  const head = read('frontend/src/features/dev-board/topic/request-head.tsx');
  assert.match(head, /ask && !s\.closed \? <FootAsk key="ask" ask=\{ask\} \/> : null,/);
  assert.match(head, /const ask = thread\.number === r\.number \? thread\.ask \|\| null : null;/);
});

test('while the foot asks it, the note in the replies points there instead of repeating the buttons', () => {
  const html = renderComponent('frontend/src/features/group-chat/transcript.tsx', 'BotOfferInFoot', { id: 5 });
  assert.match(html, new RegExp(`data-gc-bot-offer-foot="5">${message('chat:group.botOffer.inFoot').replace(/'/g, '&#x27;')}</button>$`));
  const transcript = read('frontend/src/features/group-chat/transcript.tsx');
  assert.match(transcript, /const carried = useStoreState\(footAskStore\)\.messageId;\s+if \(id != null && carried === id\) return <BotOfferInFoot id=\{id\} \/>;\s+return <BotOfferButtons id=\{id\} offer=\{offer\} \/>;/);
  assert.match(transcript, /<BotOfferChoices id=\{msg\.id\} offer=\{msg\.botOffer\} \/>/);
  assert.match(transcript, /new CustomEvent\(OPEN_ASK_EVENT, \{ detail: id \}\)/);
});
