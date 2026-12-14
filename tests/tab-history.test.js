'use strict';

// The pages inside a community, as back steps (#3620).
//
// A project's page (Hub, Discussion, Needs you, Workshop, All items) and the
// Communities screen's Needs you page are React state, not addresses. Moving
// between them used to leave no history record, so the next Back left the
// community. Each move now pushes one record at the same address naming the
// tab it shows; Back applies the tab the entry names.
//
// Run with: node --test tests/tab-history.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadTsx } = require('./lib/render-tsx');

const ROOT = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

const {
  recordTabMove, tabFromEntry, tabFromPop,
  TAB_STATE_KEY, TAB_SCOPE_KEY, TAB_HREF_KEY,
} = loadTsx('frontend/src/lib/tab-history.ts');

const HREF = 'https://example.test/#app/sunroom/dev';

/** A history stack that walks like a browser's: back and forward move it. */
function world(href = HREF) {
  const entries = [{ state: null, href }];
  let at = 0;
  const win = {
    location: { href },
    history: {
      get state() { return entries[at].state; },
      set state(value) { entries[at].state = value; },
      replaceState(state) { entries[at].state = state; },
      pushState(state) {
        entries.splice(at + 1);
        entries.push({ state, href: win.location.href });
        at += 1;
      },
      back() {
        if (at > 0) at -= 1;
        win.location.href = entries[at].href;
      },
      forward() {
        if (at < entries.length - 1) at += 1;
        win.location.href = entries[at].href;
      },
    },
  };
  return { win, entries, at: () => at, href: () => win.location.href };
}

function withWorld(href, run) {
  const w = world(href);
  global.window = w.win;
  try {
    return run(w);
  } finally {
    delete global.window;
  }
}

test('a page change pushes one record at the same address, naming the tab it opens', () => {
  withWorld(HREF, ({ win, entries, href }) => {
    recordTabMove('app:sunroom', 'status', 'workshop');
    assert.equal(entries.length, 2, 'exactly one record for the move');
    assert.equal(href(), HREF, 'the address does not move');
    assert.equal(entries[0].state[TAB_STATE_KEY], 'status', 'the entry being left remembers its tab');
    assert.equal(entries[0].state[TAB_SCOPE_KEY], 'app:sunroom');
    assert.equal(entries[1].state[TAB_STATE_KEY], 'workshop', 'the record carries the page it opens');
    assert.equal(entries[1].state[TAB_SCOPE_KEY], 'app:sunroom');
    assert.equal(entries[1].state[TAB_HREF_KEY], HREF, 'and the address it was written at');
    assert.equal(tabFromEntry('app:sunroom'), 'workshop');
    assert.equal(tabFromPop('app:sunroom').inPlace, true);
    // Other pages' records never answer for this one.
    assert.equal(tabFromEntry('app:garden'), null);
    assert.equal(tabFromEntry('communities'), null);
    assert.equal(tabFromPop('app:garden'), null);
    assert.ok(win.location.href === HREF);
  });
});

test('Back reports the page it landed on, Forward the next one', () => {
  withWorld(HREF, ({ win, entries }) => {
    recordTabMove('app:sunroom', 'status', 'workshop');
    recordTabMove('app:sunroom', 'workshop', 'needs');
    assert.equal(entries.length, 3);
    win.history.back();
    assert.deepEqual(tabFromPop('app:sunroom'), { tab: 'workshop', inPlace: true },
      'Back from Needs you returns to the Workshop');
    win.history.back();
    assert.deepEqual(tabFromPop('app:sunroom'), { tab: 'status', inPlace: true },
      'and Back again returns to the Hub');
    win.history.forward();
    assert.deepEqual(tabFromPop('app:sunroom'), { tab: 'workshop', inPlace: true },
      'Forward walks them in order');
  });
});

test('a traversal that moved the address is left to the router', () => {
  withWorld(HREF, ({ win }) => {
    recordTabMove('app:sunroom', 'status', 'workshop');
    win.location.href = 'https://example.test/#messages';
    assert.deepEqual(tabFromPop('app:sunroom'), { tab: 'workshop', inPlace: false });
  });
});

test('a page change to the page already showing records nothing', () => {
  withWorld(HREF, ({ entries }) => {
    recordTabMove('app:sunroom', 'status', 'status');
    assert.equal(entries.length, 1, 'no step for pressing the page you are on');
  });
});

test('without a window, nothing is read or written and nothing throws', () => {
  assert.equal(tabFromEntry('app:sunroom'), null);
  assert.equal(tabFromPop('app:sunroom'), null);
  assert.doesNotThrow(() => recordTabMove('app:sunroom', 'status', 'workshop'));
});

test('in the side panel beside a running app, no steps are added', () => {
  const classes = new Set(['in-side-panel']);
  global.document = { documentElement: { classList: { contains: (name) => classes.has(name) } } };
  withWorld(HREF, ({ entries }) => {
    recordTabMove('app:sunroom', 'status', 'workshop');
    assert.equal(entries.length, 1, 'the panel keeps no records');
    assert.equal(tabFromEntry('app:sunroom'), null);
  });
  delete global.document;
});

test('both community surfaces record and apply their page changes through the module', () => {
  const project = read('frontend/src/features/dev-board/workshop/workshop.tsx');
  const communities = read('frontend/src/features/workshop/index.tsx');

  assert.match(project, /import \{ recordTabMove, tabFromEntry, useBackTabs \} from '\.\.\/\.\.\/\.\.\/lib\/tab-history';/);
  assert.match(project, /useBackTabs\(\n\s*v\.slug \? `app:\$\{v\.slug\}` : null,/,
    'the project page is scoped to its app');
  assert.match(project, /recordTabMove\(v\.slug \? `app:\$\{v\.slug\}` : null, from, next\);/,
    'openTab records the page change before it sets state');
  assert.match(project, /openTab\(door\.tab\);/,
    'a door to another page routes through openTab, so it records too');
  assert.match(project, /setTab\(entryTab\(v\.slug\) \|\| freshTab\(\) \|\| 'status'\)/,
    'another project opens on the page its entry names');

  assert.match(communities, /import \{ recordTabMove, useBackTabs \} from '\.\.\/\.\.\/lib\/tab-history';/);
  assert.match(communities, /useBackTabs\(\n\s*'communities',/, 'the Communities screen is its own scope');
  assert.match(communities, /recordTabMove\('communities', current\.tab, next\)/,
    'setTab records when the screen is open and the tab really changes');
  assert.match(communities, /options\?\.fromHistory[\s\S]{0,120}?recordTabMove/,
    'a tab applied from history does not record a second step');
});
