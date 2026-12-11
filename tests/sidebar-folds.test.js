'use strict';

// Request #7543 (11 Dec 2026): the desktop sidebar's two parts, Pinned and
// Recents, each under its own heading, and each heading a button that folds
// its part shut and open.
//
// What is pinned, each a way it could quietly go back:
//
//   1. THE CHOICE: kept in this browser per person, another person's record
//      never read, a refused storage no error.
//   2. THE HEADINGS: buttons, open in the prerender, the label still the
//      group's name.
//   3. WHAT IS PUT AWAY: every row of a folded part but the community you
//      are in; the count of what waits in them rides the heading.
//   4. THE LOOK: put away only while the menu is open or peeked, so the
//      strip of icons keeps every logo; Recents keeps its heading under
//      Pinned.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadTsx, renderComponent } = require('./lib/render-tsx');
const { message } = require('./lib/platform-i18n');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

const FOLDS = 'frontend/src/features/nav/rail-folds.ts';
const RAIL = 'frontend/src/features/nav/rail-communities.tsx';
const PINNED = 'frontend/src/features/nav/rail-pinned.tsx';
const KEY = 'usernode_rail_folds_v1';

function withStorage(initial, run) {
  const store = new Map(initial == null ? [] : [[KEY, initial]]);
  const before = globalThis.window;
  globalThis.window = {
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(k, String(v)); },
    },
  };
  try { return run(store); } finally { globalThis.window = before; }
}

test('the choice: per person in this browser, and a press turns one part only', () => {
  const { foldsAfter, readRailFolds, toggleRailFold, railFoldsStore } = loadTsx(FOLDS);
  assert.deepEqual(foldsAfter([], 'recents'), ['recents']);
  assert.deepEqual(foldsAfter(['recents'], 'pinned'), ['pinned', 'recents'], 'the other part stays as it was');
  assert.deepEqual(foldsAfter(['pinned', 'recents'], 'recents'), ['pinned'], 'a second press opens it again');

  withStorage(JSON.stringify({ owner: 'jo', shut: ['recents', 'nonsense'] }), (store) => {
    assert.deepEqual(readRailFolds('jo'), ['recents'], 'only the parts there are');
    assert.deepEqual(readRailFolds('sam'), [], 'another person starts with every part open');
    assert.deepEqual(readRailFolds(null), []);
    railFoldsStore.set({ owner: 'jo', shut: ['recents'] });
    toggleRailFold('pinned', 'jo');
    assert.deepEqual(JSON.parse(store.get(KEY)), { owner: 'jo', shut: ['pinned', 'recents'] });
    // Somebody else signs in on this browser: their press starts from open.
    toggleRailFold('pinned', 'sam');
    assert.deepEqual(JSON.parse(store.get(KEY)), { owner: 'sam', shut: ['pinned'] });
    assert.deepEqual(railFoldsStore.get(), { owner: 'sam', shut: ['pinned'] });
  });
  withStorage('{not json', () => assert.deepEqual(readRailFolds('jo'), [], 'a broken record is no record'));
  // Storage refused: folded for the visit, and no error.
  const before = globalThis.window;
  globalThis.window = { localStorage: { getItem() { throw new Error('refused'); }, setItem() { throw new Error('refused'); } } };
  try {
    assert.deepEqual(readRailFolds('jo'), []);
    railFoldsStore.set({ owner: 'jo', shut: [] });
    toggleRailFold('recents', 'jo');
    assert.deepEqual(railFoldsStore.get().shut, ['recents']);
  } finally {
    globalThis.window = before;
    railFoldsStore.set({ owner: null, shut: [] });
  }
  // Never read during a render: the hook reads it in an effect.
  const src = read(FOLDS);
  const hook = src.slice(src.indexOf('export function useRailFold'), src.indexOf('export function awayCount'));
  assert.match(hook, /useEffect\(\(\) => \{[\s\S]*readRailFolds\(viewer\)[\s\S]*\}, \[viewer\]\);/);
  assert.doesNotMatch(hook, /localStorage/);
});

test('the headings: each a button, open in the prerender, its label still the group\'s name', () => {
  const recents = renderComponent(RAIL, 'RailCommunities', { shown: [] });
  assert.match(recents, new RegExp('<div class="platform-rail-head"><button type="button" class="platform-rail-fold" data-rail-fold="recents" aria-expanded="true">'
    + `<span id="platform-rail-communities-label" class="platform-rail-head-label">${message('core:rail.communities')}</span></button>`));
  const pinned = renderComponent(PINNED, 'RailPinned', {});
  assert.match(pinned, new RegExp('<button type="button" class="platform-rail-fold" data-rail-fold="pinned" aria-expanded="true">'
    + `<span id="platform-rail-pinned-label" class="platform-rail-head-label">${message('core:rail.pinned')}</span></button>`));
  assert.equal(message('core:rail.pinned'), 'Pinned');
  assert.equal(message('core:rail.communities'), 'Recents');
  // No count and nothing put away before the kept choice is read.
  assert.doesNotMatch(recents + pinned, /platform-rail-votes|data-rail-away/);
});

test('what is put away: every row of a folded part but the community you are in', () => {
  const here = (over) => ({ sidebarRows: true, screen: 'app-view', onPage: null, onApp: null, live: [], ...over });
  const record = { name: 'Notes', iconUrl: null, iconEmoji: null };
  const row = (props) => renderComponent(RAIL, 'RailCommunityRow', { slug: 'notes', record, ...props });
  assert.doesNotMatch(row({ here: here() }), /data-rail-away/, 'open, nothing is marked');
  assert.match(row({ here: here(), folded: true }),
    /<div class="platform-rail-row" data-rail-row="notes" data-rail-away="">/, 'folded, the row is put away');
  assert.doesNotMatch(row({ here: here({ onPage: 'notes' }), folded: true }), /data-rail-away/, 'but not the one whose page is up');
  assert.doesNotMatch(row({ here: here({ onApp: 'notes' }), folded: true }), /data-rail-away/, 'nor the one whose app is on screen');
  // The "Pin here" slot is not a row, so a tile can be dropped on a folded Pinned.
  assert.doesNotMatch(read(PINNED), /data-rail-pin-drop=""[^>]*data-rail-away/);

  // The count on a folded heading: what waits in the rows put away.
  const { awayCount } = loadTsx(FOLDS);
  const info = { a: { needs: 2 }, b: { needs: 3 }, c: { needs: 4, unchosen: true }, d: {} };
  assert.equal(awayCount(['a', 'b', 'c', 'd', 'unknown'], [null, null], info), 5, 'an unchosen one and a zero say nothing');
  assert.equal(awayCount(['a', 'b'], ['b', null], info), 2, 'the one you are in keeps its own count on its row');
  const fold = (props) => renderComponent(RAIL, 'RailFold', { part: 'recents', onToggle() {}, children: 'Recents', ...props });
  assert.match(fold({ folded: true, away: 5 }),
    new RegExp(`aria-expanded="false">Recents<span class="platform-rail-votes" aria-hidden="true">5</span><span class="sr-only">${message('core:tabs.votesWaiting', { count: 5 })}</span></button>`));
  assert.doesNotMatch(fold({ folded: true, away: 0 }), /platform-rail-votes/, 'zero says nothing');
  assert.doesNotMatch(fold({ folded: false, away: 5 }), /platform-rail-votes/, 'open, the rows say it themselves');
});

test('the look: put away only while the menu is open or peeked, and Recents keeps its heading', () => {
  const css = read('public/css/app.css');
  const OPEN = 'html:root #platform-tabs:is(:not(.platform-tabs-folded), .platform-tabs-peek)';
  assert.ok(css.includes(`  ${OPEN} .platform-rail-row[data-rail-away],\n  ${OPEN} .platform-rail-row[data-rail-away] + .platform-rail-nest {\n    display: none;\n  }`),
    'the row and what is nested under it, never on the strip of icons');
  assert.doesNotMatch(css, /^\s*(?:html:root )?(?:#platform-tabs )?\.platform-rail-row\[data-rail-away\]/m, 'no rule that reaches the strip');
  assert.doesNotMatch(css, /#platform-rail-communities > \.platform-rail-head \{ display: none; \}/, 'each part has its own heading');
  assert.match(css, /\.platform-rail-fold\[aria-expanded="false"\]::after \{ transform: rotate\(-45deg\); \}/, 'the arrow turns sideways when folded');
  assert.match(css, /\.platform-rail-fold:focus-visible \{ outline: 2px solid var\(--lit-ink\); outline-offset: 1px; \}/);
  // The rows stay the groups' own children: dapp.json's checks select them so.
  const rail = read(RAIL);
  assert.match(rail, /\{rows\.map\(\(slug\) => <RailCommunityRow key=\{slug\} slug=\{slug\} here=\{here\} folded=\{folded\} \/>\)\}/);
});
