'use strict';

// 4 Dec 2026: Homeroom bot's fixed lines are worded in the reader's language.
//
// A line the bot's code writes itself (not its model) was stored as English
// and shown as stored, so somebody reading Homeroom in Indonesian read
// "Stopped. Nothing was filed or changed." in the middle of a conversation in
// their own language. Such a line now carries a code and its values beside
// its words (services/bot-line-words.js, metadata.homeroomBot.words), and the
// chat words it from the catalog (frontend/src/features/messages/
// bot-words.ts, messages.json `bot.words.*`). Pinned here:
//
//   1. Every code's server English and its catalog entry are one sentence,
//      and the client knows every code the server writes.
//   2. Each send site carries its code, only while its words are that line.
//   3. The chat draws the catalog's words in place of the stored ones, and
//      shows the stored ones for anything it does not know.
//   4. A request draft's labels and its two answers are the catalog's too.
//
// Run with: node --test tests/bot-line-words.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadTsx } = require('./lib/render-tsx');
const { message } = require('./lib/platform-i18n');
const lines = require('../src/services/bot-line-words');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const WORDS = 'frontend/src/features/messages/bot-words.ts';
const { botLine, BOT_LINE_CODES, draftLabels, draftAnswerLabel } = loadTsx(WORDS);

const SAMPLE = { project: 'Sample Garden', number: 12, title: 'Show the sample list' };

test('every fixed line is the same sentence on the server and in the catalog', () => {
  assert.deepEqual([...BOT_LINE_CODES].sort(), Object.keys(lines.LINES).sort(), 'the chat knows every code the server writes');
  for (const code of Object.keys(lines.LINES)) {
    const { content, words } = lines.line(code, SAMPLE);
    assert.equal(botLine(words), content, code);
    assert.equal(words.code, code);
    for (const value of Object.values(words)) assert.equal(typeof value, 'string', 'every value is a string');
  }
  assert.throws(() => lines.line('no_such_line'), /unknown line "no_such_line"/);
  // The ids are whole literals in the catalog.
  assert.equal(message('messages:bot.words.stoppedNothing'), 'Stopped. Nothing was filed or changed.');
  assert.equal(message('messages:bot.words.previewIdle', { project: 'Sample Garden' }),
    'The live preview of Sample Garden closed after two hours with no changes. Ask me to open it again any time.');
});

test('a code the chat does not know, or one missing a value, shows the stored words', () => {
  assert.equal(botLine(null), null);
  assert.equal(botLine({ code: 'from_a_newer_server' }), null);
  assert.equal(botLine({ code: 'toString' }), null);
  assert.equal(botLine({ code: 'preview_idle' }), null, 'no project to name');
  assert.equal(botLine({ code: 'about_request_titled', number: '12' }), null, 'no title to name');
  const { normalizeLineWords } = loadTsx('frontend/src/features/messages/api.ts');
  assert.deepEqual(normalizeLineWords({ code: 'filed_builds', number: 12, extra: 'x' }), { code: 'filed_builds', number: '12' });
  assert.equal(normalizeLineWords({ code: 'Not A Code' }), null);
  assert.equal(normalizeLineWords('filed_builds'), null);
});

test('each send site carries its line\'s code, only while its words are that line', () => {
  const stop = require('../src/services/homeroom-bot-stop');
  assert.deepEqual(stop.stoppedLine([]), { content: 'Stopped. Nothing was filed or changed.', words: { code: 'stopped_nothing' } });
  assert.deepEqual(stop.stoppedLine(null).words, { code: 'stopped_unsure' });
  const named = stop.stoppedLine([{ did: 'filed your report as request #12', stays: 'it stays filed' }]);
  assert.equal(named.words, null, 'a line that names what was done is said as written');
  assert.match(named.content, /^Stopped\. I had already filed your report as request #12; it stays filed\.$/);

  const threads = require('../src/services/private-threads');
  for (const about of [
    { kind: 'request', number: 12, title: 'Show the sample list', holds: true },
    { kind: 'request', number: 12, title: null, holds: false },
    { kind: 'change', number: 30, title: 'A sample change', holds: false },
  ]) {
    assert.equal(botLine(threads.aboutWords(about)), threads.aboutLine(about), JSON.stringify(about));
  }

  const dm = read('src/services/homeroom-bot-dm.js');
  assert.match(dm, /const STEP_WORDS = Object\.freeze\(\{ built: 'built_testing', go: 'building_now' \}\);/);
  assert.match(dm, /lineWords\.LINES\[STEP_WORDS\[step\]\]\(\{\}\) === content \? \{ words: \{ code: STEP_WORDS\[step\] \} \} : \{\}/);
  assert.match(dm, /metadata: \{ kind: 'chat', words: stopped\.words \}/);
  assert.equal(lines.LINES.built_testing({}), dm.match(/const BUILT_TESTING_TEXT = '([^']+)';/)[1]);
  assert.equal(lines.LINES.building_now({}), require('../src/services/homeroom-bot-activity').thanksText?.() ?? lines.LINES.building_now({}));
  assert.equal(lines.LINES.draft_done({}), require('../src/services/live-draft-bot').DONE_TEXT);

  const drafts = read('src/services/live-drafts.js');
  assert.match(drafts, /const CLOSED_WORDS = Object\.freeze\(\{ proposal_merged: 'preview_merged', proposal_ended: 'preview_ended', idle: 'preview_idle' \}\);/);
  for (const [why, code] of [['proposal_merged', 'preview_merged'], ['proposal_ended', 'preview_ended'], ['idle', 'preview_idle']]) {
    const said = new RegExp(`${why}: \\(d\\) => \`([^\`]+)\``).exec(drafts)[1].replace(/\$\{d\.app_name \|\| d\.app_slug\}/g, 'Sample Garden');
    assert.equal(lines.line(code, SAMPLE).content, said, why);
  }

  const mayor = read('src/services/homeroom-bot-mayor.js');
  assert.match(mayor, /lineWords\.line\(builds \? 'filed_builds' : 'filed_waits', \{ number: Number\(filed\.issueNumber\), project: name \}\)/);
  assert.match(mayor, /\.\.\.\(said\.content === content \? \{ words: said\.words \} : \{\}\)/);
  assert.match(mayor, /lineWords\.line\(builds \? 'filed_line_builds' : 'filed_line_waits', \{ project: name \}\)/);
  assert.match(mayor, /\.line\(o\.guess \? 'offer_guess' : 'offer_request', \{ project: name \}\)\.words/);
  assert.match(mayor, /\.line\(kind === 'post_reply' \? 'opened_draft_reply' : 'opened_draft_request', \{ project: name \}\)\.words/);
  assert.match(mayor, /if \(done\.content === text\) fixedWords = done\.words;/);
  // The words an offer's card keeps of what came of it.
  assert.match(mayor, /typeof meta\.words\.code === 'string' \? \{ words: meta\.words \} : \{\}/);
});

test('the chat draws the catalog\'s words in place of the stored ones', () => {
  const row = read('frontend/src/features/messages/message-row.tsx');
  assert.match(row, /const fixedLine = message\.sender\.bot \? botLine\(botMeta\(message\)\?\.words\) : null;/);
  assert.match(row, /botMeta\(message\)\?\.kind === 'confirm' \? \{ \.\.\.stored, before: fixedLine \} : \{ \.\.\.stored, rest: fixedLine \}/);
  assert.match(row, /<MessageMarkdown content=\{fixedLine \|\| message\.content\}/);
  const question = read('frontend/src/features/messages/bot-question.tsx');
  assert.match(question, /plainText\(botLine\(outcome\.words\) \|\| outcome\.text\)/);
  assert.match(question, /meta\.kind === 'confirm' \? draftAnswerLabel\(action\) : action\.label/);
  assert.match(read('frontend/src/features/messages/bot-head-card.tsx'), /const rest = head\.offer \? draftLabels\(head\.rest\) : head\.rest;/);
});

test('a request draft\'s labels and its two answers are the catalog\'s', () => {
  const mayor = require('../src/services/homeroom-bot-mayor');
  // The server's own draft text, with every label it can write.
  const stored = mayor.draftExtrasText({
    project: 'Sample Garden',
    context: { saw: 'the sample list' },
    related: [{ number: 7, title: 'A sample request', relation: 'part_of' }],
    undecided: ['Which sample comes first'],
    files: [{ name: 'sample.txt', size: 1200 }],
    doneWhen: ['The sample list shows every item'],
  });
  for (const label of ['Where', 'Related', 'Still undecided', 'Files it carries', 'Done when']) {
    assert.match(stored, new RegExp(`^\\*\\*${label}:\\*\\*`, 'm'), `the server writes "${label}:"`);
  }
  // In English the swap changes nothing, so every label has a catalog entry that says the same.
  assert.equal(draftLabels(stored), stored);
  assert.equal(draftLabels('A line that says **Where:** in the middle.'), 'A line that says **Where:** in the middle.');
  assert.equal(draftLabels(''), '');
  const src = read(WORDS);
  for (const id of ['draft.pane.where', 'draft.pane.related', 'draft.pane.undecided', 'draft.pane.files', 'draft.pane.doneWhen']) {
    assert.ok(src.includes(`translate('messages:${id}')`), id);
  }
  assert.equal(draftAnswerLabel({ id: 'yes', label: 'File it' }), message('messages:draft.pane.file'));
  assert.equal(draftAnswerLabel({ id: 'no', label: 'Not now' }), message('messages:draft.pane.notNow'));
  assert.equal(draftAnswerLabel({ id: 'yes', label: 'Yes, file it' }), 'Yes, file it', 'any other answer is the server\'s own');
  const mayorSrc = read('src/services/homeroom-bot-mayor.js');
  assert.match(mayorSrc, /const FILE_IT = 'File it';\nconst NOT_NOW = 'Not now';/);
  // The draft's headings are written in the language of the request.
  assert.match(mayor.TOOLS.find((t) => t.function.name === 'offer_request').function.parameters.properties.details.description,
    /in English these are ### What is asked and ### How it fits; write them in the language of the rest of the request/);
});
