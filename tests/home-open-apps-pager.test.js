'use strict';

// The More apps pager on Home keeps its page numbers on one row (#7518).
// It used to draw a button per page, and with nine pages the row wrapped onto
// a second line on a phone (the issue's screenshot). The list draws
// pageWindow(pages, at, near) instead: the first and last page and the page
// you are on with a neighbour each side, or the current page alone under
// 480px, with "…" where pages are skipped. The CSS row no longer wraps. The
// list is frontend/src/features/home/more-list.tsx since 15 Dec 2026, which
// Home's More apps (open-apps.tsx) and the Communities page's More
// communities both draw.
//
// Run with: node --test tests/home-open-apps-pager.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createElement, loadTsx, renderToHtml } = require('./lib/render-tsx');
const { message } = require('./lib/platform-i18n');

const ROOT = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const SOURCE = read('frontend/src/features/home/more-list.tsx');
const OPEN = read('frontend/src/features/home/open-apps.tsx');
const CSS = read('public/css/app.css');

let mod = null;
const pageWindow = (...args) => {
  mod = mod || loadTsx('frontend/src/features/home/more-list.tsx');
  return mod.pageWindow(...args);
};

const numbers = (row) => row.filter((n) => n !== 'gap');

test('every page shows when they all fit the window', () => {
  assert.deepEqual(pageWindow(3, 1, 1), [0, 1, 2]);
  assert.deepEqual(pageWindow(5, 2, 1), [0, 1, 2, 3, 4]);
  assert.deepEqual(pageWindow(1, 0, 1), [0]);
});

test('"..." stands in for skipped pages, even when it skips only one', () => {
  // The spec's edge-case table, wide (near 1) and narrow (near 0).
  assert.deepEqual(pageWindow(5, 2, 0), [0, 'gap', 2, 'gap', 4]);
  assert.deepEqual(pageWindow(9, 0, 1), [0, 1, 'gap', 8]);
  assert.deepEqual(pageWindow(9, 2, 1), [0, 1, 2, 3, 'gap', 8]);
  assert.deepEqual(pageWindow(9, 4, 1), [0, 'gap', 3, 4, 5, 'gap', 8]);
  assert.deepEqual(pageWindow(9, 8, 1), [0, 'gap', 7, 8]);
  assert.deepEqual(pageWindow(9, 0, 0), [0, 'gap', 8]);
  assert.deepEqual(pageWindow(9, 2, 0), [0, 'gap', 2, 'gap', 8]);
  assert.deepEqual(pageWindow(9, 4, 0), [0, 'gap', 4, 'gap', 8]);
  assert.deepEqual(pageWindow(9, 8, 0), [0, 'gap', 8]);
});

test('never more than five numbers wide, three narrow, and the ends always there', () => {
  for (let pages = 1; pages <= 30; pages++) {
    for (let at = 0; at < pages; at++) {
      for (const [near, most] of [[1, 5], [0, 3]]) {
        const row = pageWindow(pages, at, near);
        const nums = numbers(row);
        assert.ok(nums.length <= most, `${pages} pages at ${at}, near ${near}: ${row.join(' ')}`);
        assert.equal(nums[0], 0, 'the first page is always drawn');
        assert.equal(nums[nums.length - 1], pages - 1, 'the last page is always drawn');
        assert.ok(nums.includes(at), 'the page you are on is always drawn');
        for (let i = 1; i < nums.length; i++) assert.ok(nums[i] > nums[i - 1], 'numbers rise, never repeat');
        for (let i = 1; i < row.length; i++) assert.ok(!(row[i] === 'gap' && row[i - 1] === 'gap'), 'no two gaps in a row');
      }
    }
  }
});

test('the pager row does not wrap, and the gap mark is drawn', () => {
  const rules = [...CSS.matchAll(/\.home-h-pages \{([^}]*)\}/g)].map((m) => m[1]);
  assert.ok(rules.length, '.home-h-pages is declared in app.css');
  assert.ok(rules.some((body) => /flex-wrap:\s*nowrap/.test(body)), 'the row does not wrap');
  assert.ok(rules.every((body) => !/flex-wrap:\s*wrap/.test(body)), 'the wrap is gone');
  assert.match(CSS, /\.home-h-page-gap \{[^}]*color: var\(--home-h-mut\)/, 'the "…" is plain muted text');
});

test('the component draws the window, narrow first, wide from 480px', () => {
  assert.match(SOURCE, /useMinWidth\(480\)/, 'the width picks the window');
  assert.match(SOURCE, /pageWindow\(pages, at, wide \? 1 : 0\)/, 'the window follows the width');
  assert.match(SOURCE, /className="home-h-page-gap" aria-hidden="true"/, 'the gap is not a button and is hidden from screen readers');
});

// The Discover heading's sort pill was cut off at a phone's right edge
// (#7539): the heading and the pill could neither shrink nor wrap. Under
// 768px the row now wraps, the pill keeps its size and moves to the line's
// end, and the heading takes the signed-out Home's phone size.
function narrowBlocks() {
  const out = [];
  const re = /@media\s*\(max-width:\s*767\.98px\)\s*\{/g;
  let m;
  while ((m = re.exec(CSS))) {
    let i = re.lastIndex;
    let depth = 1;
    for (; i < CSS.length && depth > 0; i++) {
      if (CSS[i] === '{') depth += 1;
      else if (CSS[i] === '}') depth -= 1;
    }
    out.push(CSS.slice(m.index, i));
  }
  return out;
}

function bodyOf(block, selector) {
  for (const rule of block.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (rule[1].includes(selector)) return rule[2];
  }
  return null;
}

test('More apps\' head wraps its count and sort on a phone instead of cutting them (#7539)', () => {
  // The sort moved from the section's heading to More apps' head on 9 Dec
  // 2026, with the count: the head wraps at every width, and its tools keep
  // their size at the line's end.
  const ruleOf = (selector) => (CSS.match(new RegExp(`\\n${selector.replace(/\./g, '\\.')} \\{([^{}]*)\\}`)) || [])[1];
  const head = ruleOf('.home-h-listhead');
  assert.ok(head, 'the list head is drawn');
  assert.match(head, /flex-wrap:\s*wrap/, 'the head wraps');

  const tools = ruleOf('.home-h-listtools');
  assert.ok(tools, 'the count and the sort are drawn');
  assert.match(tools, /flex:\s*none/, 'the sort keeps its size');
  assert.match(tools, /margin-inline-start:\s*auto/, 'the sort sits at the line\'s end');
  assert.match(SOURCE, /<span className="home-h-listtools">\s+<span className="home-h-range" data-home-h-range="">\{range\}<\/span>\s+\{list\.length > 1 \? sortMenu : null\}/);

  const blocks = narrowBlocks();
  const narrow = blocks.find((block) => block.includes('#home-screen #home-join-section > .home-area-label > span:first-child'));
  assert.ok(narrow, 'a max-width: 767.98px block sets the Discover heading');
  const heading = bodyOf(narrow, '> span:first-child');
  assert.ok(heading, 'the heading words are drawn');
  assert.match(heading, /font-size:\s*1\.6875rem/, 'the phone heading matches the signed-out Home');

  // Nothing on the signed-in Home hides the sort or lets it be squeezed.
  for (const rule of CSS.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = rule[1];
    if (!/#home-screen/.test(selector)) continue;
    if (!/(\.home-h-listtools|\[data-home-join-sort-box\])/.test(selector)) continue;
    const body = rule[2];
    assert.doesNotMatch(body, /display:\s*none/, `the sort is never hidden: ${selector.trim()}`);
    const shrink = body.match(/flex-shrink:\s*(\d+(?:\.\d+)?)/);
    assert.ok(!shrink || Number(shrink[1]) === 0, `the sort is never squeezed: ${selector.trim()}`);
    assert.doesNotMatch(body, /flex:\s*[1-9]/, `the sort never grows over the label: ${selector.trim()}`);
  }
});

test('a card of Discover more apps keeps Home\'s soft edge, on Featured and on More apps, signed in and signed out', () => {
  // Asked for with Featured's rows (9 Dec 2026): the hairline and short lift
  // every other card on Home has, as these cards had before 8 Dec, where
  // More apps had an ink outline with a 2px foot since #7528. The grid's own
  // rule points the card's tokens there, so both Homes draw it.
  const grid = (CSS.match(/\n\.home-h-grid \{([^{}]*)\}/) || [])[1];
  assert.ok(grid, 'the grid points the card\'s tokens at Home\'s');
  assert.match(grid, /--cm-radius:\s*20px/);
  assert.match(grid, /--cm-edge:\s*var\(--one-card-edge\)/);
  assert.match(grid, /--cm-edge-on:\s*inset 0 0 0 1px var\(--one-hair-on\), var\(--one-lift\)/);
  assert.match(CSS, /\n\.home-h-gitem > \.cm-card \{ flex: 1 1 auto; \}/, 'no outline of its own');
  assert.doesNotMatch(CSS, /home-h-card-edge/, 'the ink edge is gone, token and all');
  // Both of Featured's grids and More apps' are the one class, so they cannot differ:
  // Featured's two (featured-rows.tsx: the empty one its columns are read off,
  // and the one drawing of all its rows) and the list's two (more-list.tsx).
  assert.equal((read('frontend/src/features/home/featured-rows.tsx').match(/className="cm-grid home-h-grid"/g) || []).length, 2);
  assert.doesNotMatch(OPEN, /cm-grid/, 'the page draws no grid of its own');
  assert.equal((SOURCE.match(/className="cm-grid home-h-grid"/g) || []).length, 2);
});

test('Home\'s More apps and the Communities page\'s More communities are one list (15 Dec 2026)', () => {
  // Asked for "with code reuse, in case things change in the future": both
  // pages render the one component (more-list.tsx), each naming its list,
  // and neither draws a grid, a pager or a sort of its own.
  const JOIN = read('frontend/src/features/home/communities-to-join.tsx');
  assert.match(OPEN, /<MoreList\s/);
  assert.match(JOIN, /<MoreList\s/);
  assert.match(OPEN, /label=\{kind \? ta\(`auth:guest\.category\.\$\{kind\}`\) : t\('home:open\.more'\)\}/);
  assert.match(JOIN, /label=\{t\('home:join\.more'\)\}/);
  for (const [name, src] of [['open-apps.tsx', OPEN], ['communities-to-join.tsx', JOIN]]) {
    assert.doesNotMatch(src, /data-home-h-pages|data-home-h-list|data-home-join-sort=|pageWindow\(|IntersectionObserver|data-home-join-more|data-home-join-end/,
      `${name} draws no list of its own`);
  }
  // The list carries its look by its own scope, wherever it is mounted: the
  // --home-h-* tokens it reads (the cream ground stays the two Homes')...
  assert.match(CSS, /html:root :is\(#home-screen, #auth-landing-screen\[data-guest-h\] \[data-guest-h\], \[data-more-list\], \[data-home-join-featured\]\) \{\s*--home-h-paper:/);
  assert.match(CSS, /html:root\.dark :is\(#home-screen, #auth-landing-screen\[data-guest-h\] \[data-guest-h\], \[data-more-list\], \[data-home-join-featured\]\) \{\s*--home-h-paper:/);
  const ground = CSS.match(/html:root :is\(#home-screen, #auth-landing-screen\[data-guest-h\] \[data-guest-h\]\) \{([^}]*)\}/);
  assert.ok(ground && /background-color: var\(--home-h-paper\)/.test(ground[1]), 'the cream ground is the pages\' alone');
  // ...its sort pill and its failed block's card...
  assert.match(CSS, /html:root \[data-more-list\] \.wip-sort > select \{[^}]*height: 36px; min-height: 36px; border-radius: 9999px;/);
  assert.match(CSS, /html:root \[data-more-list\] \.wip-sort \{ color: var\(--home-h-ink\); \}/);
  assert.match(CSS, /html:root :is\(#home-screen, \[data-more-list\]\) \.wip-card \{/);
  // ...and no page keeps a copy of any of it.
  assert.doesNotMatch(CSS, /#home-join-section \.wip-sort|\[data-guest-h\] \.wip-sort|#communities-all-section select|\.wip-filterbar > \.wip-sort/);

  // Drawn on the Communities page: Home's head, its three sorts, eight cards
  // to a page and the page numbers, less what is already yours.
  const { CommunitiesToJoin } = loadTsx('frontend/src/features/home/communities-to-join.tsx');
  const apps = Array.from({ length: 20 }, (_, i) => ({
    slug: `c${i}`, name: `Community ${i}`, description: null, category: null, featured: false,
    active_users: 20 - i, member_count: 1, created_at: '2026-06-01T00:00:00.000Z',
  }));
  const html = renderToHtml(createElement(CommunitiesToJoin, {
    apps, exclude: new Set(['c0']), signedIn: true, query: '',
    ids: { section: 'communities-all-section', featured: 'communities-all-featured-label' },
  }));
  assert.match(html, new RegExp('<div class="min-w-0" data-more-list=""><div class="home-h-listhead"><h3 class="home-h-cap" data-home-join-rest="">'
    + `${message('home:join.more')}</h3><span class="home-h-listtools"><span class="home-h-range" data-home-h-range="">1–8 of 19</span><span class="wip-sort" data-home-join-sort-box="">`));
  assert.match(html, /<option value="trending"[^>]*>Most active<\/option><option value="new"[^>]*>New<\/option><option value="week"[^>]*>Most built this week<\/option><\/select>/);
  assert.equal((html.match(/data-home-join-sort=""/g) || []).length, 1, 'one sort, the list\'s');
  assert.deepEqual([...html.matchAll(/data-home-h-row="([^"]+)"/g)].map((m) => m[1]), ['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8']);
  assert.match(html, /<nav class="home-h-pages" aria-label="[^"]+" data-home-h-pages="">/);
  assert.doesNotMatch(html, /data-home-join-more|data-home-join-end/, 'no endless scroll, no end line');
});
