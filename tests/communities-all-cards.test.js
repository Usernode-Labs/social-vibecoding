'use strict';

// ALL COMMUNITIES (1 Dec 2026): the Communities page's first section, two of
// the task lists' cards shut, as doors (features/communities/all-cards.tsx):
// Needs you, which opens #needs and counts what that page lists, and All
// workshop threads, which opens #homeroom-bot and counts what its cards hold,
// by the page's own reads and rules (features/ai/tally.ts).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadTsx, renderComponent } = require('./lib/render-tsx');
const { message } = require('./lib/platform-i18n');

const ROOT = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const TALLY = 'frontend/src/features/ai/tally.ts';
const CARDS = 'frontend/src/features/communities/all-cards.tsx';

const app = { slug: 'garden', name: 'Garden', icon_url: null, icon_emoji: null };
const thread = (threadId, stage, extra = {}) => ({
  threadId, number: threadId, kind: 'request', title: `Thread ${threadId}`, app, change: null,
  href: `#app/garden/dev/issues/${threadId}`, group: 'next', work: { stage }, at: new Date().toISOString(), ...extra,
});

test('the Needs you card counts #needs\'s feed as the task lists count a feed row: a vote is a vote in both places', () => {
  const { needsTally } = loadTsx(TALLY);
  const { factsOf } = loadTsx('frontend/src/features/dev-board/list/task-model.ts');
  const feed = [
    { kind: 'proposal', id: 1, number: 11, title: 'A change', app },
    { kind: 'governance', id: 2, title: 'A decision', app },
    { kind: 'question', id: 3, title: 'A question', app, request: { number: 4, title: 'Its request' } },
  ];
  const tally = needsTally(feed);
  assert.equal(tally.count, 3, 'every item the page lists');
  const facts = factsOf('needs', tally.facts).map((f) => [f.id, f.n]);
  assert.deepEqual(facts, [['project:boardList.card.needs.votes', 2], ['project:boardList.card.needs.other', 1]]);
  assert.equal(tally.faces.length, 3, 'a face for each, for the deck');
  assert.deepEqual(needsTally(null), { count: 0, facts: [], faces: [] });
});

test('the All workshop threads card counts what the page\'s cards hold, by its own rules, and its parts add up', () => {
  const { threadsTally } = loadTsx(TALLY);
  const work = {
    private: [],
    next: [thread(1, 'being_made', { by: 'bot' })],
    waiting: [thread(2, 'up_for_vote', { votes: { yes: 1, need: 3 } }), thread(3, 'reading', { work: { stage: 'reading', line: { code: 'waiting' } } })],
    live: [thread(4, 'live', { group: 'live' })],
  };
  const tally = threadsTally(work, []);
  assert.equal(tally.done, 1, 'Done\'s this week');
  assert.equal(tally.needs + tally.running + tally.waiting + tally.done, tally.total, 'the bar is the whole of it');
  assert.equal(tally.total, 4);
  assert.equal(tally.waiting, 2, 'up for a vote and not started both wait, with nothing running on them');
  const empty = threadsTally({ private: [], next: [], waiting: [], live: [] }, []);
  assert.equal(empty.total, 0);
  // One spelling of the page's two reads (its index.tsx uses it too).
  assert.match(read('frontend/src/features/ai/index.tsx'), /const paths = threadListPaths\(!!qs\);/);
  assert.match(read(CARDS), /const paths = threadListPaths\(demoOn\(\)\);/);
});

test('the section\'s first render is the shipped markup: hidden, both cards doors with their numbers to come', () => {
  const html = renderComponent(CARDS, 'AllCommunitiesCards', { shown: false, ready: false });
  assert.match(html, /<section id="communities-overview-section" class="px-3" hidden=""/);
  assert.match(html, />All communities</);
  assert.match(html, /<div id="communities-all-cards"><div class="board-card" data-ai-sheet="needs" data-board-card="shut"/);
  assert.match(html, /<a href="#needs" class="board-card-head" aria-label="Open Needs you: 0 waiting on you" data-board-card-door="">/);
  assert.match(html, /<a href="#homeroom-bot" class="board-card-head"[^>]*data-board-card-door="">/);
  assert.match(html, /<span class="board-card-n" aria-hidden="true" data-board-card-n=""><\/span>/, 'no number until it is read');
  assert.doesNotMatch(html, /aria-expanded/, 'a door, never a disclosure');
  // Read in effects, each showing, and again when the shell says who is signed in.
  const src = read(CARDS);
  assert.match(src, /if \(!shown \|\| !ready \|\| typeof window === 'undefined' \|\| !\(window as any\)\.App\?\.user\) return undefined;/);
  assert.match(src, /document\.addEventListener\('sv:session', again\);/);
  assert.match(src, /void readNeedsFeed\(\)\.then/);
});

test('the Needs you card is marked by sky ink and a dot, never a tinted head that reads as a hover', () => {
  const css = read('public/css/app.css');
  const oweRules = css.split('\n').filter((line) => line.includes('.board-card[data-owe]'));
  assert.ok(!oweRules.some((line) => line.includes('.board-card[data-owe] .board-card-head') && line.includes('--one-sky-tint')),
    'no rule fills a Needs you head with the sky tint');
  assert.ok(oweRules.some((line) => line.includes('.board-card-name::before') && line.includes('var(--one-sky-ink)')),
    'a dot before the name, in the sky ink');
  assert.ok(oweRules.some((line) => line.includes(':is(.board-card-n, .board-card-name)') && line.includes('color: var(--one-sky-ink)')),
    'the number and name in the sky ink');
  assert.ok(oweRules.some((line) => line.includes('--board-card-tone: var(--one-sky-ink)')),
    'the fact bar keeps the sky ink');
});

test('the cards say a zero plainly and are placed above Pinned, stacked on a phone and two across from 768px', () => {
  assert.equal(message('communities:page.all.title'), 'All communities');
  assert.equal(message('communities:page.all.needs.none'), 'Nothing needs you');
  assert.equal(message('communities:page.all.threads.name'), 'All workshop threads');
  assert.equal(message('communities:page.all.threads.done', { count: 12 }), '12 done this week');
  const page = read('frontend/src/features/communities/index.tsx');
  assert.ok(page.indexOf('<AllCommunitiesCards') < page.indexOf('id="communities-pinned-section"'));
  const css = read('public/css/app.css');
  assert.match(css, /html:root #communities-all-cards \{ display: grid; grid-template-columns: minmax\(0, 1fr\); gap: 12px; \}/);
  assert.match(css, /@media \(min-width: 768px\) \{\s*html:root #communities-all-cards \{ grid-template-columns: repeat\(2, minmax\(0, 1fr\)\); \}/);
  // A declared check holds the section, its two doors and their numbers.
  const check = JSON.parse(read('dapp.json')).tests.find((t) => t.path === '/?demo=1#communities' && /communities-overview-section/.test(t.expectSelector || ''));
  assert.ok(check, 'folded into the Communities page\'s own check');
});
