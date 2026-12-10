'use strict';

// #7231: the Homeroom bot list's head card holds New chat's + and the All
// projects chip inside its own padding at every list width.
//
// Why it overflowed: the head card was a grid with one implicit auto track,
// whose minimum is its items' min-content. The search field's input brought
// in its built-in width (about 20 characters), so the track was wider than
// the card at the 280px list floor: the hero line stretched past the card
// (the + with it) and the tools line believed it had room, so the search and
// the chip shared one line and the chip ran over the edge.
//
// What this pins:
//   1. The head card's one column is minmax(0, 1fr), and its two lines can
//      be narrower than their contents.
//   2. The search field's input has no width of its own; it grows by flex-1.
//   3. The filter chip may shrink, so its truncate label can end in "…",
//      in the ONE LOOK block and in its className (the classic look too).
//
// Run with: node --test tests/ai-head-fit.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const APP_CSS = fs.readFileSync(path.join(ROOT, 'public/css/app.css'), 'utf8');
const LISTS = fs.readFileSync(path.join(ROOT, 'frontend/src/features/ai/lists.tsx'), 'utf8');

// The declarations of the first rule whose selector is exactly `selector`.
function rule(selector) {
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = APP_CSS.match(new RegExp(`(?:^|\\n)\\s*${esc}\\s*\\{([^}]*)\\}`));
  assert.ok(m, `no rule for ${selector}`);
  return m[1];
}

test('the head card is one column that can be narrower than its contents', () => {
  // 10 Dec 2026: the head card is gone. All workshop threads' head is the
  // Workshop's pane (list-pane.tsx), which keeps data-ai-sheet="head" for the
  // page's checks; no rule may draw a box of its own on it, or the page's head
  // is narrower than the Workshop's (tests/all-threads-shell.test.js).
  // (A rule on `.ai-lists > [data-ai-sheet="head"]` is the old card's and
  // cannot reach the pane, which holds .ai-lists rather than sitting in it.)
  assert.doesNotMatch(APP_CSS, /(?<!> )\[data-ai-sheet="head"\]\s*\{/, 'nothing draws the old head card on the pane');
  assert.match(LISTS, /<ListPane\s+data-ai-sheet="head"/);
});

test('the search field grows by flex-1 alone: no built-in input width', () => {
  assert.match(rule('html:root #ai-screen [data-ai-search-box]'), /min-width: 7rem;/, 'the label keeps its own floor');
  assert.match(rule('html:root #ai-screen [data-ai-search-box] > input'), /width: 0;/);
});

// 10 Dec 2026: the filter chip is the Workshop's: the page's title is the
// project picker, and on a phone the same picker is the switch's pill.
const HEAD = fs.readFileSync(path.join(ROOT, 'frontend/src/features/ai/all-projects-head.tsx'), 'utf8');

test('the project picker may shrink, so its label can end in an ellipsis', () => {
  const title = HEAD.slice(HEAD.indexOf('className="dev-ws-headhero-switch"'), HEAD.indexOf('</button>'));
  assert.match(title, /data-ai-project-more=""/, 'the title is the picker');
  assert.match(title, /<span className="min-w-0 truncate">\{face\.words\}<\/span>/, 'the label is the part that shortens');
  const pill = HEAD.slice(HEAD.indexOf('export function AllProjectsSwitch'));
  const own = /className="(dev-ws-switch [^"]*)"/.exec(pill);
  assert.ok(own, 'the pill has a className');
  assert.match(own[1], /\bmin-w-0\b/);
  assert.match(own[1], /\bshrink\b/, 'the pill may shrink');
  assert.doesNotMatch(own[1], /shrink-0/, 'shrink-0 is what kept the chip past the card');
});

test('the chip\'s glyphs keep their size while its label shortens', () => {
  const pill = HEAD.slice(HEAD.indexOf('export function AllProjectsSwitch'));
  const button = pill.slice(pill.indexOf('<button'), pill.indexOf('</button>'));
  assert.match(button, /\{face\.only \? <SmallTile app=\{face\.only\} \/> : <HomeroomBotIcon className="h-4 w-4 shrink-0"/, 'a picked project keeps its tile');
  assert.match(button, /<ChevronDownIcon className="h-4 w-4 shrink-0/, 'so does the chevron');
  assert.match(button, /<span className="dev-ws-switch-name min-w-0 truncate">\{face\.words\}<\/span>/, 'the label is the part that shortens');
});
