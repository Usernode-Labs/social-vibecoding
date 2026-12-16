'use strict';

// THE TIME AFTER THE NUMBER (7 Dec 2026). Under 520px of list (a phone, or
// the Workshop's list beside an open thread) a row draws no second line, so
// "evan · 5d ago" is hidden and the one small line under the title said the
// number alone ("R#7364"). It now says how long ago too, after a middle dot,
// in the words the wide row's second line uses: "R#7364 · 5d ago".
//
//   frontend/src/features/ai/lists.tsx            RowButton: `where`, then `when`
//   frontend/src/features/ai/lines.ts             Line.when
//   frontend/src/features/dev-board/list/board-list.tsx   entryLine: when = b.ago
//   frontend/locales/en/messages.json             ai.row.whereWhen

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { renderComponent } = require('./lib/render-tsx');
const { message } = require('./lib/platform-i18n');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const line = (extra = {}) => ({
  key: 'r:7364',
  kind: 'request',
  app: null,
  glyph: 'hand',
  number: 7364,
  title: 'Give the platform\'s GitHub App "Actions: Read" access',
  right: 'Reply',
  tooltip: 'Give the platform\'s GitHub App "Actions: Read" access',
  why: null,
  owe: true,
  open() {},
  project: '',
  ref: 'R#7364',
  sub: 'evan · 5d ago',
  pic: null,
  end: { kind: 'act', text: 'Reply' },
  ...extra,
});
const row = (extra) => renderComponent('frontend/src/features/ai/lists.tsx', 'Row', { line: line(extra) });

test('the narrow row says how long ago after the number, with the middle dot', () => {
  assert.equal(message('messages:ai.row.whereWhen', { where: 'R#7364', when: '5d ago' }), 'R#7364 · 5d ago');
  const html = row({ when: '5d ago' });
  assert.match(html, /data-ai-line-where="">R#7364 · 5d ago</, 'its one small line: the number, then when');
  // The wide row is as it was: the number in its column, who and when under the title.
  assert.match(html, /data-ai-line-number="">R#7364</, 'the number column keeps the number alone');
  assert.match(html, /data-ai-line-why="">evan · 5d ago</, 'the second line keeps who and when');
  // A list that names the project puts it on its own line above the title
  // (#7781) and keeps the time after the number alone.
  const named = row({ when: '5d ago', project: 'Homeroom' });
  assert.match(named, /data-ai-line-project="">Homeroom</, 'its project on its own line');
  assert.match(named, /data-ai-line-where="">R#7364 · 5d ago</, 'the number, then when, with no project repeated');
});

test('a row naming a project but no number shows the project alone, as before', () => {
  const html = row({ project: 'Homeroom', ref: '', when: '5d ago' });
  assert.match(html, /data-ai-line-project="">Homeroom</);
  assert.doesNotMatch(html, /data-ai-line-where=/, 'no number: no small line');
});

test('a private thread in no project keeps "Only you" on its small line', () => {
  // #7781: its project word is its number, so it gets no line of its own.
  const html = row({ kind: 'private', project: message('messages:ai.short.private'), ref: '' });
  assert.doesNotMatch(html, /data-ai-line-project=/, 'no project line');
  assert.match(html, new RegExp(`data-ai-line-where="">${message('messages:ai.short.private')}<`));
});

test('a row with no time, or no number, keeps its line as it was', () => {
  assert.match(row({}), /data-ai-line-where="">R#7364</, 'no time: the number alone');
  assert.match(row({ when: '' }), /data-ai-line-where="">R#7364</);
  assert.doesNotMatch(row({ when: '5d ago', ref: '' }), /data-ai-line-where=/, 'no number: no line, and no time alone');
});

test('the Workshop\'s board rows hand the narrow line the time their second line says', () => {
  const list = read('frontend/src/features/dev-board/list/board-list.tsx');
  const fn = list.slice(list.indexOf('const entryLine = (item: Item<Line>): Line => {'), list.indexOf('const itemLines ='));
  assert.match(fn, /sub: rowWords\(b, \{ whoFirst: true, code: false \}\),/, 'who and when, from the brief');
  assert.match(fn, /\n\s+when: b\.ago,\n/, 'the same `ago` rowWords says (work-row.tsx), not a second clock');
  const lists = read('frontend/src/features/ai/lists.tsx');
  assert.match(lists, /const where = place && line\.when \? t\('messages:ai\.row\.whereWhen', \{ where: place, when: line\.when \}\) : place;/);
});
