'use strict';

// Where the bot sends what it cannot build. A request to change how a
// project's changes are approved, or who can see it, is not code: its
// creator or admins set it in the Who can see & change it sheet (#4666), so
// the triage, the DM chat and the thread replies say where, instead of
// leaving it "for the group" (Homeroom Maps #30, read five times to the same
// answer). And something that already exists is answered with where to
// find it, not only that it exists.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
const SHEET = /⋯,\s+Settings & rules,\s+Who can see & change it/;

test('the triage sends an approval-rule or visibility change to the sheet, as a person verdict that says where and who', () => {
  const bot = require('../src/services/homeroom-bot');
  const named = bot.deciderNote({
    requester: 'evan', members: 19, requesterDecides: false,
    deciders: [{ username: 'ann', role: 'creator' }, { username: 'bo', role: 'admin' }],
  });
  assert.match(named, /- A request to change how this project's changes are approved \(who says yes, how many yeses\) or who can see it is not code: @ann or @bo can change it on the project's page, under ⋯, Settings & rules, Who can see & change it, as one proposal for the group\. It is `person`, and `reason` says where and who\./);
  assert.match(bot.deciderNote({ requester: 'ann', members: 19, requesterDecides: true, role: 'creator' }), /is not code: @ann can change it on the project's page/);
  assert.match(bot.deciderNote({ requester: 'ann', members: 1, requesterDecides: true }), /is not code: its creator or admins can change it/);
  // In the note, which a look on a project with somebody to name carries: the
  // triage prompt's parts each have a budget of their own
  // (homeroom-bot-prompt-parts.js).
  assert.doesNotMatch(read('src/prompts/homeroom-bot-triage.md'), /Who can see & change it/);
});

test('#6252: a go-ahead from the person the note named is decided in the read, and not asked for again', () => {
  const bot = require('../src/services/homeroom-bot');
  assert.equal(bot.goAheadNote(null), null);
  assert.equal(bot.goAheadNote({}), null);
  const note = bot.goAheadNote({ by: 'evan' });
  assert.match(note, /^==== A GO-AHEAD FROM THEIR CHAT ====/);
  assert.match(note, /@evan, who your last note on this request named, said to go ahead in their private chat with you just now\./);
  assert.match(note, /is decided: judge the rest as usual\. Do not return `person` for it again\./);
  assert.match(note, /Database changes that could lose data already stored are still `person`, with `go_ahead` false and `cannot_because` "destructive_db"; `reason` says what kind of change this is in plain words, once\./);
  // #6770: a go-ahead re-read can still return an answered explanation.
  assert.match(note, /So is a request that only asks for an explanation, with `cannot_because` "explanation": `reason` is its answer\./);
  assert.match(note, /It never names the person who gave the go-ahead or anybody who said it in the third person, and never says somebody has to approve it\./);
  // #6430: the same go-ahead typed in the request's own discussion.
  const inThread = bot.goAheadNote({ by: 'evan', where: 'thread' });
  assert.match(inThread, /^==== A GO-AHEAD FROM THIS REQUEST'S DISCUSSION ====/);
  assert.match(inThread, /said to go ahead in this request's discussion just now, in reply to your last note\. Their words are below in the discussion\./);
  const decider = { requester: 'evan', members: 1, requesterDecides: true };
  const withGoAhead = bot.triagePromptFor({ seed: 'SEED', issueNumber: 13, decider, goAhead: { by: 'evan' } });
  assert.ok(withGoAhead.indexOf(note) > withGoAhead.indexOf(bot.deciderNote(decider)), 'after the decider note');
  assert.equal(bot.triagePromptFor({ seed: 'SEED', issueNumber: 13 }), bot.triagePromptFor({ seed: 'SEED', issueNumber: 13, goAhead: null }),
    'unchanged without a go-ahead, as the benchmark replays');
});

// 30 Nov 2026, Pourover Coffee #21: asked for one change to plan v2, "Plan
// only for now", the re-plan returned `person` with `operator_work`, naming
// the requester's own Build it as the setup outside the code. The read was
// never told that its ready verdict on a plan its requester was shown builds
// nothing (the look forces the plan path: plannedWithRequester).
test('a plan its requester was shown, made again: the read is told its ready verdict builds nothing', () => {
  const bot = require('../src/services/homeroom-bot');
  assert.equal(bot.replanNote(null), null);
  const note = bot.replanNote({ requester: 'bruno' });
  assert.match(note, /^==== YOUR PLAN FOR THIS REQUEST, MADE AGAIN ====/);
  assert.match(note, /Your plan for this request was shown to @bruno and has not become a change\. This read plans it again: a `ready` verdict here builds nothing\. Its new plan goes to @bruno, and nothing is built until they say Build it\./);
  assert.match(note, /"Plan only for now", "not yet" and "Nothing is built until you say Build it" in the discussion are that wait: never a reason for `person` or a `question`, and never `operator_work`\./);
  assert.match(note, /Plan it as the discussion asks now, and keep what nobody asked to change\./);
  assert.doesNotMatch(note, /—/, 'no em dashes in what the model is shown to copy');
  assert.match(bot.replanNote({ requester: null }), /shown to its requester and has not become a change\. .* nothing is built until it says Build it\./);
  // In the whole prompt, after the go-ahead note, and on a continued read,
  // which is how a re-plan minutes after the plan is usually read.
  const withNote = bot.triagePromptFor({ seed: 'SEED', issueNumber: 21, replan: { requester: 'bruno' } });
  assert.ok(withNote.includes(note));
  assert.ok(withNote.indexOf(note) < withNote.indexOf('==== PLATFORM REFERENCE'), 'before the reference, with the other notes');
  const continued = bot.continuedTriagePrompt({ seed: 'SEED', issueNumber: 21, replan: { requester: 'bruno' } });
  assert.ok(continued.includes(note));
  assert.ok(continued.indexOf(note) < continued.indexOf('==== DECIDE IT AGAIN ===='));
  // Without one, both are what they were, as the benchmark replays an older look.
  assert.equal(bot.triagePromptFor({ seed: 'SEED', issueNumber: 21 }), bot.triagePromptFor({ seed: 'SEED', issueNumber: 21, replan: null }));
  assert.doesNotMatch(bot.continuedTriagePrompt({ seed: 'SEED', issueNumber: 21 }), /MADE AGAIN/);
  // The look asks once, from the same test that forces the plan path, and
  // records it for the replay.
  const src = read('src/services/homeroom-bot.js');
  assert.match(src, /const replan = liveMode && !requester\?\.firstVersion\n {4}&& await plannedWithRequester\(pool, \{ appId: app\.id, issueNumber \}\)/);
  assert.match(src, /if \(replan\) snapshot\.extra\.replan = replan;/);
  assert.match(src, /continuedTriagePrompt\(\{ seed, issueNumber, personPlan: promptInput\.personPlan, replan: promptInput\.replan \|\| null \}\)/);
  assert.match(read('src/services/bench/runner.js'), /replan: snapshot\.extra\?\.replan \|\| null,/);
});

test('the DM chat and the thread replies say where those are set, and that it is not built', () => {
  const mayor = require('../src/services/homeroom-bot-mayor').systemPrompt({ username: 'ann' });
  assert.match(mayor, SHEET);
  assert.match(mayor, /A request to change them is not built: say where it is changed, and that its creator or admins\n {2}can do it\./);
  const voice = require('../src/services/homeroom-bot-voice').systemPrompt({ app: { name: 'Maps' }, place: { type: 'issue' }, tools: [] });
  assert.match(voice, SHEET);
  assert.match(voice, /A request to change them is not built:\n {2}say so, and where\./);
});

test('"it already exists" says where to find it, in the words on screen', () => {
  const triage = read('src/prompts/homeroom-bot-triage.md');
  assert.match(triage, /- `done`: true only with `person` or `empty`, when all it asks for already exists or is done; `reason` says where on screen, and its members are offered a vote to close it\./);
  const mayor = require('../src/services/homeroom-bot-mayor').systemPrompt({ username: 'ann' });
  assert.match(mayor, /When something they ask for already exists, say where they find it, in the words they see on screen: the\n {2}screen or tab and the button to tap\./);
  const voice = require('../src/services/homeroom-bot-voice').systemPrompt({ app: { name: 'Maps' }, place: { type: 'issue' }, tools: [] });
  assert.match(voice, /When something asked for already exists,\n {2}say where people find it, in the words they see on screen/);
});

test('#4501: a name that is not exactly the project\'s is a guess; case, spaces, punctuation and a slug\'s suffix are not', () => {
  const { guessedProject } = require('../src/services/homeroom-bot-mayor');
  const app = { name: 'Gym Tracker', slug: 'gym-tracker-9de81f' };
  assert.equal(guessedProject('Gym Trackr', app), 'Gym Trackr');
  assert.equal(guessedProject('the gym app', app), 'the gym app');
  for (const exact of ['Gym Tracker', 'gym tracker', 'GYM-TRACKER', 'gym-tracker-9de81f', 'gym-tracker', ' Gym  Tracker ']) {
    assert.equal(guessedProject(exact, app), null, exact);
  }
  assert.equal(guessedProject(undefined, app), null, 'nothing named, nothing to confirm');
  assert.equal(guessedProject('', app), null);
});

test('the DM chat passes the name as written and offers similar open requests; a thread names them too', () => {
  const mayor = require('../src/services/homeroom-bot-mayor').systemPrompt({ username: 'ann' });
  assert.match(mayor, /Pass the project's name as they wrote it \(named\): when it is not\n {2}exactly one of theirs, the card asks "Did you mean \.\.\.\?", so never say it is the closest match and carry on\./);
  assert.match(mayor, /When they answer No, another app, list the few of their projects \(my_projects\) whose names are closest and\n {2}ask which\./);
  assert.match(mayor, /When offer_request names similar open requests, say so and offer to add their words to one of\n {2}them \(comment_on_request\) instead\./);
  const src = read('src/services/homeroom-bot-mayor.js');
  assert.match(src, /const similar = await require\('\.\/request-similarity'\)\.openSimilar\(app, title, \{ github: ctx\.deps\?\.github \}\);/);
  assert.match(read('src/services/homeroom-bot-voice.js'), /const similar = await require\('\.\/request-similarity'\)\.openSimilar\(app, title, \{ github: ctx\.deps\?\.github \}\);/);
  // #7783: the note and the prompt line say the reply must name them by number.
  assert.match(src, /similarNote: 'These open requests on the same project look like the same thing\. Say so, show them as cards,/);
  assert.match(mayor, /When offer_request names similar open requests, say so and offer to add their words to one of\n {2}them \(comment_on_request\) instead\./);
});

test('#7783: both offer paths name the lookalikes in the reply even when the model left them out', () => {
  // The voice's thread offer keeps them on the turn and the reply adds the line.
  const voiceSrc = read('src/services/homeroom-bot-voice.js');
  assert.match(voiceSrc, /if \(similar\.length\) ctx\.similarOffered = \{ slug: app\.slug, similar \};/);
  assert.match(voiceSrc, /text = require\('\.\/request-similarity'\)\.withSimilarLine\(text, similar,/);
  assert.match(voiceSrc, /When the result names similar open requests, name each by number in your reply and offer to add their words to one instead\./);
  // The chat's offer does the same, from its offer object.
  const mayorSrc = read('src/services/homeroom-bot-mayor.js');
  assert.match(mayorSrc, /if \(similar\.length\) ctx\.similarOffered = \{ slug: app\.slug, similar, offer \};/);
  assert.match(mayorSrc, /text = require\('\.\/request-similarity'\)\.withSimilarLine\(withoutEmDashes\(text\), similar,/);
  // And the rule itself is the offer's own, not a second one.
  const { withSimilarLine } = require('../src/services/request-similarity');
  assert.equal(typeof withSimilarLine, 'function');
});
