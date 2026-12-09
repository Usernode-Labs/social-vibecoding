'use strict';

// THE WORKSHOP'S OTHER PAGES. The Workshop's front page (24 Nov 2026,
// workshop/front-page.tsx) went with the old Workshop on 9 Dec 2026: the
// Workshop place is its list. What it opened stays: Earlier weeks and
// Private requests, pages in the tab as a week's page is, and the viewer's
// own threads on the project, read from their own route.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createElement, loadTsx, renderToHtml } = require('./lib/render-tsx');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const WORKSHOP = read('frontend/src/features/dev-board/workshop/workshop.tsx');

const week = (over) => ({
  key: 'thisWeek', title: 'This week', startMs: Date.UTC(2026, 10, 23), endMs: Date.UTC(2026, 10, 24), live: true, line: '',
  counts: { closed: 7, partial: false }, fresh: [], seen: [], ...over,
});

test('the front page is gone, and nothing draws or styles it', () => {
  assert.equal(fs.existsSync(path.join(root, 'frontend/src/features/dev-board/workshop/front-page.tsx')), false);
  assert.doesNotMatch(WORKSHOP, /WorkshopFront|from '\.\/front-page'/);
  assert.doesNotMatch(read('public/css/app.css'), /\.dev-ws-front-(?!chev|private)[a-z]|@keyframes ws-front-run|@container ws-front\b/,
    'no rule of its own is left (its Private requests row keeps its own)');
  const catalog = JSON.parse(read('frontend/locales/en/project.json'));
  // Its words went too, but for the two its other pages still say (Earlier weeks' and Private requests' rows).
  assert.deepEqual(Object.keys(catalog).filter((id) => id.startsWith('workshop.front.')).sort(),
    ['workshop.front.earlier.none', 'workshop.front.private.row']);
});

test('the Workshop\'s list opens its other pages in the tab, as a week\'s page', () => {
  // Its other pages open in the tab as a week's does: Earlier weeks and Private requests.
  assert.match(WORKSHOP, /export const EARLIER_WEEKS = '@earlier';\nexport const PRIVATE_PAGE = '@private';/);
  // The weeks' pages: the list's (30 Nov 2026, its Done card's earlier weeks).
  assert.match(WORKSHOP, /const weekPages = tab === 'all';/);
  assert.match(WORKSHOP, /\{weekPages && frontPage === EARLIER_WEEKS \? \(\n\s+<EarlierWeeks/);
  assert.match(WORKSHOP, /\{weekPages && frontPage === PRIVATE_PAGE && slug \? <PrivateRequestsPage slug=\{slug\} onBack=\{closeFrontPage\} \/> : null\}/);
  // Mark all seen is where the log is read now, on a returning visit.
  assert.match(WORKSHOP, /const markSeen = v\.since \? \{ any: sinceRows\.length > 0, onClear: clearSince \} : null;/);
  const { EarlierWeeks } = loadTsx('frontend/src/features/dev-board/workshop/week-pages.tsx');
  const page = renderToHtml(createElement(EarlierWeeks, {
    weeks: [week({ key: 'lastWeek', title: '', live: false })], firstWeek: Date.UTC(2026, 10, 9), onWeek: () => {}, onBack: () => {},
    seen: { any: true, onClear: () => {} },
  }));
  assert.match(page, /data-ws-weeks-page=""[\s\S]*?<button type="button" class="dev-ws-since-clear un-touch-target" data-ws-since-clear="">Mark all seen<\/button>[\s\S]*?<button type="button" class="dev-ws-week" data-ws-week="lastWeek">/);
  assert.match(page, /data-ws-week-start="">This project started the week of/);
});

test('the viewer\'s threads are read from their own route, which the thread-by-number route passes on', () => {
  const threads = read('src/routes/threads.js');
  assert.match(threads, /router\.get\('\/api\/apps\/:slug\/threads\/:number', async \(req, res, next\) => \{\n(?:\s*\/\/[^\n]*\n)*\s*if \(req\.params\.number === 'yours'\) return next\(\);/);
  const server = read('server.js');
  assert.ok(server.indexOf("require('./src/routes/threads')") < server.indexOf("require('./src/routes/ai-work')"), 'the threads routes are mounted first');
  assert.match(read('src/routes/ai-work.js'), /router\.get\('\/api\/apps\/:slug\/threads\/yours',/);
  // Asked for while Yours is on, once a project: never by every page built from the board's view
  // (each declared check is a fresh page, and the read shares a rate limit with the chat's other reads).
  assert.match(read('public/js/app-view.js'), /if \(key === 'yours' && AppView\._kanbanFilters\.yours\) AppView\._loadYours\(\);/);
  assert.doesNotMatch(read('public/js/app-view.js'), /if \(meId != null\) AppView\._loadYours\(\);/);
});
