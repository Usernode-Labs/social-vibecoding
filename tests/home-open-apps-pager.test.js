'use strict';

// The More apps pager on Home keeps its page numbers on one row (#7518).
// It used to draw a button per page, and with nine pages the row wrapped onto
// a second line on a phone (the issue's screenshot). frontend/src/features/
// home/open-apps.tsx now draws pageWindow(pages, at, near) instead: the first
// and last page and the page you are on with a neighbour each side, or the
// current page alone under 480px, with "…" where pages are skipped. The CSS
// row no longer wraps.
//
// Run with: node --test tests/home-open-apps-pager.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadTsx } = require('./lib/render-tsx');

const ROOT = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const SOURCE = read('frontend/src/features/home/open-apps.tsx');
const CSS = read('public/css/app.css');

let mod = null;
const pageWindow = (...args) => {
  mod = mod || loadTsx('frontend/src/features/home/open-apps.tsx');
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

test('signed in, a card of Discover more apps keeps Home\'s soft edge, on Featured and on More apps', () => {
  // Asked for with Featured's rows (9 Dec 2026): the hairline and short lift
  // every other card on Home has, as these cards had before 8 Dec. The ink
  // outline with its 2px foot is the signed-out Home's.
  const soft = (CSS.match(/\nhtml:root #home-screen \.home-h-grid \{([^{}]*)\}/) || [])[1];
  assert.ok(soft, 'the signed-in grid points the card\'s tokens at Home\'s');
  assert.match(soft, /--cm-radius:\s*20px/);
  assert.match(soft, /--cm-edge:\s*var\(--one-card-edge\)/);
  assert.match(soft, /--cm-edge-on:\s*inset 0 0 0 1px var\(--one-hair-on\), var\(--one-lift\)/);
  assert.doesNotMatch(soft, /home-h-card-edge/, 'no ink edge signed in');
  assert.match(CSS, /\nhtml:root #home-screen \.home-h-gitem > \.cm-card \{ border: 0; \}/, 'no ink outline signed in');
  // Both grids are the one class, so Featured and More apps cannot differ.
  assert.equal((SOURCE.match(/className="cm-grid home-h-grid"/g) || []).length, 5);
  // The signed-out Home keeps the landing's ink edge.
  assert.match(CSS, /\n\.home-h-gitem > \.cm-card \{ flex: 1 1 auto; border: 1px solid var\(--home-h-card-edge\); \}/);
});

