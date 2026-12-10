'use strict';

// SOFT ALTERNATING ROWS (10 Dec 2026, request #7628). Every second row in a
// band of the Workshop's List and the Homeroom bot tab wears a very faint
// tint, so a long list is easier to follow across. The row you have open,
// a row asking for a vote to close, hover and everything else stay as they
// were, and the open and amber rows still count in the pattern.
//
// What this pins:
//   1. STRIPE_ROW is ROW's own literal plus the tint, about 2% zinc in the
//      light and 3% white in the dark.
//   2. Rows alternate plain, tinted, plain, tinted within a band, counted in
//      React (a row's button is a first child, so an `odd:` class would match
//      every one of them).
//   3. Show more continues the pattern into the rows it reveals.
//   4. The lit row and the vote-to-close row keep their own colour and still
//      count, so the rows around them do not shift.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { renderComponent } = require('./lib/render-tsx');

const ROOT = path.join(__dirname, '..');
const LISTS = 'frontend/src/features/ai/lists.tsx';
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const app = { slug: 'homeroom', name: 'Homeroom', icon_url: null, icon_emoji: null };
const line = (n, extra = {}) => ({
  key: `thread:${n}`,
  kind: 'work',
  app,
  glyph: 'chat',
  number: n,
  title: `Thread ${n}`,
  right: '',
  tooltip: `Thread ${n}`,
  why: null,
  owe: false,
  open: () => {},
  project: 'Homeroom',
  ref: `R#${n}`,
  when: '5m ago',
  ...extra,
});

const render = (lines, first = Infinity) => renderComponent(LISTS, 'BandRows', { lines, first });
const striped = (html) => (html.match(/data-ai-striped=""/g) || []).length;
const classOf = (html, title) => {
  const at = html.indexOf(`>${title}<`);
  assert.ok(at > 0, `${title} is drawn`);
  const open = html.lastIndexOf('<button', at);
  return html.slice(open, html.indexOf('>', open));
};

test('STRIPE_ROW is the row plus a very soft tint', () => {
  const src = read(LISTS);
  const at = src.indexOf('const STRIPE_ROW = ');
  assert.ok(at > 0, 'STRIPE_ROW is drawn');
  const literal = src.slice(at, src.indexOf(';\n', at));
  assert.match(literal, /bg-zinc-900\/\[0\.02\]/);
  assert.match(literal, /dark:bg-white\/\[0\.03\]/);
  assert.match(literal, /hover:bg-zinc-900\/\[0\.035\]/, 'hover stays');
  assert.match(literal, /active:bg-zinc-900\/\[0\.06\]/, 'press stays');
  // The class pick checks the open row and the vote-to-close row first.
  const pick = src.slice(src.indexOf('className={line.lit ?'), src.indexOf('onClick={line.open}'));
  assert.match(pick, /line\.lit \?[\s\S]*line\.closes \? CLOSE_ROW : striped \? STRIPE_ROW : ROW/);
  // Show more continues the count from the rows already in sight.
  assert.equal((src.match(/from=\{visible\.length\}/g) || []).length, 2, 'both folded places continue');
});

test('every second row is tinted, the first plain', () => {
  const html = render([line(1), line(2), line(3), line(4)]);
  assert.equal(striped(html), 2, 'rows 2 and 4');
  assert.doesNotMatch(classOf(html, 'Thread 1'), /bg-zinc-900\/\[0\.02\]/);
  assert.match(classOf(html, 'Thread 2'), /bg-zinc-900\/\[0\.02\]/);
  assert.doesNotMatch(classOf(html, 'Thread 3'), /bg-zinc-900\/\[0\.02\]/);
  assert.match(classOf(html, 'Thread 4'), /bg-zinc-900\/\[0\.02\]/);
  // A band of one row is plain.
  assert.equal(striped(render([line(1)])), 0);
});

test('Show more carries the pattern into the rows it reveals', () => {
  // One row in sight, three folded: the pattern runs on from the first.
  const html = render([line(1), line(2), line(3), line(4)], 1);
  assert.equal(striped(html), 2, 'rows 2 and 4, folded included');
  assert.match(classOf(html, 'Thread 2'), /bg-zinc-900\/\[0\.02\]/);
  assert.doesNotMatch(classOf(html, 'Thread 3'), /bg-zinc-900\/\[0\.02\]/);
  assert.match(classOf(html, 'Thread 4'), /bg-zinc-900\/\[0\.02\]/);
});

test('the open row and the vote-to-close row keep their colour and still count', () => {
  const html = render([line(1), line(2, { lit: true }), line(3, { closes: 12 }), line(4)]);
  const lit = classOf(html, 'Thread 2');
  assert.match(lit, /bg-\[color:var\(--lit-tint\)\]/, 'the open row keeps its lit tint');
  assert.doesNotMatch(lit, /data-ai-striped/);
  const closes = classOf(html, 'Thread 3');
  assert.match(closes, /bg-\[color:var\(--state-attention-bg\)\]/, 'the vote-to-close row keeps its amber');
  assert.doesNotMatch(closes, /data-ai-striped/);
  // Row 4 is tinted as it would be without them: the lit and amber rows
  // held their places in the count, so the rows around them do not shift.
  assert.match(classOf(html, 'Thread 4'), /bg-zinc-900\/\[0\.02\]/);
  assert.equal(striped(html), 1);
});
