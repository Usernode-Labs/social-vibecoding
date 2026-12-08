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
