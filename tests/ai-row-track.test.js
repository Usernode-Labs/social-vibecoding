'use strict';

// 11 Dec 2026 (request #7677): the progress bar moved from a private thread
// into the created task. An open task row in the Homeroom bot tab and in a
// project's Workshop draws its request's five-step bar under its title
// (frontend/src/features/ai/lists.tsx Row, through the compact inline
// TrackBar in frontend/src/features/messages/bot-track.tsx). One read of
// GET /api/ai/tracks serves every row.
//
// Run with: node --test tests/ai-row-track.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadTsx, renderToHtml, createElement } = require('./lib/render-tsx');
const { message } = require('./lib/platform-i18n');
const { withWords } = require('./lib/work-words');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const LISTS = 'frontend/src/features/ai/lists.tsx';
const LINES = 'frontend/src/features/ai/lines.ts';
const TRACK = 'frontend/src/features/messages/bot-track.tsx';
const WORK = 'frontend/src/features/messages/bot-work.tsx';
const TASK_CARDS = 'frontend/src/features/dev-board/list/task-cards.tsx';

const APP = { slug: 'garden', name: 'Garden club', icon_url: null, icon_emoji: null };
const at = (stage) => withWords({ stage, why: null, reason: null, line: null, whoseMove: null, since: null });
const track = (number, stage = 'building', step = 'build') => ({
  key: `garden#${number}`, appSlug: 'garden', appName: 'Garden club', iconUrl: null, iconEmoji: null,
  issueNumber: number, title: 'Night theme', firstVersion: false, work: at(stage), step,
  waitingOn: null, busy: false, try: 1, tryStartedAt: null, tryStarts: [], since: null, rootId: null, askId: null,
  proposalId: null, sessionId: null, links: { request: `#app/garden/dev/issues/${number}`, proposal: null, project: '#app/garden' },
});

function line(over = {}) {
  return {
    key: 'request:12', kind: 'request', app: APP, glyph: 'chat', number: 12, request: 12,
    title: 'Night theme', right: 'Building', tooltip: 'Building', why: null, owe: false, open() {},
    project: 'Garden club', ref: 'R#12', sub: '2m ago', end: { kind: 'state', text: 'Building' },
    ...over,
  };
}

// The real TrackBar and ENDED_STAGES, with the store's lookup answered by
// the test: a row asks for the track of the request it names.
function rowWith(tracks) {
  const real = loadTsx(TRACK);
  const lists = loadTsx(LISTS, {
    stubs: {
      '../messages/bot-track': {
        ...real,
        useTrackOf: (item) => (item && tracks[item.issueNumber]) || null,
      },
    },
  });
  return (props) => renderToHtml(createElement(lists.Row, props));
}

test('an open row with its request\'s track draws the five steps under the title', () => {
  const draw = rowWith({ 12: track(12) });
  const html = draw({ line: line() });
  assert.match(html, /data-ai-row-track=""/, 'the row says it has the bar');
  assert.match(html, /data-bot-track-bar="building"/, 'the track bar is drawn');
  assert.equal((html.match(/data-bot-track-step=/g) || []).length, 5, 'five steps');
  assert.match(html, /data-bot-track-step="build" data-state="now"/, 'the step it is on is lit');
  assert.match(html, new RegExp(`aria-label="${message('messages:bot.track.bar', { state: 'Building', step: 2, name: 'Build' })}"`),
    'the spoken name the app already uses');
  // Inside the row's button, as spans: a button holds no div.
  const button = html.slice(html.indexOf('<button'), html.indexOf('</button>'));
  assert.match(button, /data-ai-row-track=""/);
  assert.match(button, /<span class="flex flex-col gap-1 mt-1 max-w-\[180px\]" role="img"/);
  assert.doesNotMatch(button, /<div/, 'no block element inside the button');
});

test('a row shows no bar without a matching track, for an ended track, or with no request', () => {
  const draw = rowWith({ 12: track(12) });
  assert.doesNotMatch(draw({ line: line({ request: 13 }) }), /data-ai-row-track/, 'another number: no track');
  const ended = rowWith({ 12: track(12, 'live', 'live') });
  assert.doesNotMatch(ended({ line: line() }), /data-ai-row-track/, 'live: the work is over');
  const closed = rowWith({ 12: track(12, 'closed', null) });
  assert.doesNotMatch(closed({ line: line() }), /data-ai-row-track/, 'closed: no bar');
  assert.doesNotMatch(draw({ line: line({ request: null }) }), /data-ai-row-track/, 'no request named: no bar');
  assert.doesNotMatch(draw({ line: line({ app: null }) }), /data-ai-row-track/, 'no project to key its track: no bar');
});

test('the request a row names is its own, a change\'s first, or a private thread\'s about one', () => {
  const { privateRequestOf, threadRequestOf } = loadTsx(LINES);
  const privateRow = (sub) => ({ rootId: 41, sub });
  assert.equal(privateRequestOf(privateRow({ id: 'messages:ai.row.privateAbout', values: { project: 'Garden club', number: 12 } })), 12);
  assert.equal(privateRequestOf(privateRow({ id: 'messages:ai.row.privateFiled', values: { project: 'Garden club', number: 13 } })), 13);
  assert.equal(privateRequestOf(privateRow({ id: 'messages:ai.row.privatePosted', values: { number: 14 } })), 14);
  assert.equal(privateRequestOf(privateRow({ id: 'messages:ai.row.privateAboutChange', values: { number: 15 } })), null,
    'about a change, not a request');
  assert.equal(privateRequestOf(privateRow({ id: 'messages:ai.row.privateDraft', values: { project: 'Garden club' } })), null);
  assert.equal(privateRequestOf({ rootId: null, sub: { id: 'messages:ai.row.privateAbout', values: { number: 12 } } }), null,
    'not a private thread');
  assert.equal(privateRequestOf(privateRow({ id: 'messages:ai.row.privateAbout', values: {} })), null);

  assert.equal(threadRequestOf({ kind: 'work', number: 12 }), 12);
  assert.equal(threadRequestOf({ kind: 'general', number: 12 }), 12);
  assert.equal(threadRequestOf({ kind: 'private', number: 12 }), 12);
  assert.equal(threadRequestOf({ kind: 'change', number: 7 }), null, 'a change\'s own thread is numbered by its change');
  assert.equal(threadRequestOf({ kind: 'decision', number: 3 }), null, 'a decision is no request');
  assert.equal(threadRequestOf({ kind: 'work', number: null }), null);
});

test('one read of the tracks serves every row, only while the list is shown', () => {
  const { botWorkReadNeeded } = loadTsx(WORK);
  assert.equal(botWorkReadNeeded(true, null, false), true, 'shown, nothing read, nothing on its way');
  assert.equal(botWorkReadNeeded(false, null, false), false, 'a list not shown reads nothing');
  assert.equal(botWorkReadNeeded(true, { tracks: [] }, false), false, 'what was read is kept');
  assert.equal(botWorkReadNeeded(true, null, true), false, 'a read already on its way');

  const cards = read(TASK_CARDS);
  assert.match(cards, /useBotWorkRead\(tracks\);/);
  assert.match(cards, /tracks\?: boolean;/);
  assert.match(read(LISTS), /tracks=\{signedIn\}/, 'the bot tab passes whether the viewer is signed in');
  assert.match(read('frontend/src/features/dev-board/list/board-list.tsx'), /tracks=\{signedIn\}/, 'a project\'s Workshop too');
});
