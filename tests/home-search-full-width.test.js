'use strict';

// #1951: the home search field was capped at max-w-xl (576px) and sat against
// the home column's left edge, so on anything wider than a phone it looked
// off-centre. It now spans the column, which is itself capped and centred —
// so the field is full-width on a phone and centred, edge to edge with the
// content below it, on a desktop.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const HOME = read('frontend/src/features/home/index.tsx');
const CSS = read('public/css/app.css');

test('the search field has no width cap of its own: it fills the welcome hero\'s words column', () => {
  // The welcome hero (18 Dec 2026) holds Home's search, the whole width of
  // its words column on a computer too: no cap on the wrapper or the field.
  assert.match(HOME, /<div className="relative home-hero-search">\s*<SearchIcon/,
    'the search field sits in a wrapper of its own in the hero');
  assert.ok(CSS.includes('html:root #home-screen .home-hero-search { width: 100%; }'), 'spans the column');
  assert.doesNotMatch(CSS, /\.home-hero-search \{[^}]*max-width/);
  assert.match(HOME, /id="home-search-input"[\s\S]{0,300}?className="w-full /, 'and the input fills it');
});

test('the column it spans is capped and centred', () => {
  const i = CSS.indexOf('\n.home-column {');
  assert.ok(i >= 0);
  const body = CSS.slice(i, CSS.indexOf('\n}', i));
  assert.match(body, /max-width: 64rem;/);
  assert.match(body, /margin-inline-start: auto;/);
  assert.match(body, /margin-inline-end: auto;/);
  // Same column as the content below, so the edges line up.
  assert.match(HOME, /<div id="home-body" className="home-column /);
});
