'use strict';

// #7280: the username is changed in one place, the Sign-in part's Username
// row. Profile shows it read-only, and the note under it is a plain
// "Change username" link to that row, not "Change your handle in Settings"
// on a page that already is Settings. Pressed while its address is already
// the page's, the link still takes the person there and opens the form.
//
// Run with: node --test tests/profile-username-link.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadTsx } = require('./lib/render-tsx');
const { message } = require('./lib/platform-i18n');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
const SOURCE = 'frontend/src/features/profile/profile-details-card.tsx';

test('the note under the read-only username says Change username and links to the Sign-in row', () => {
  assert.equal(message('profile:details.handleNote'), 'Change username');
  const src = read(SOURCE);
  assert.match(src, /id=\{`\$\{id\}-handle`\}[^\n]*readOnly/, 'the username field stays read-only');
  assert.match(src, /className="profile-details-handle-note" id=\{`\$\{id\}-handle-note`\} href=\{USERNAME_PART_HREF\} onClick=\{goToUsernamePart\}>\{t\('profile:details\.handleNote'\)\}/);
  assert.match(src, /USERNAME_PART_HREF = '#settings\/username'/);
});

function withPage(hash, { part = true, change = true } = {}, run) {
  const calls = [];
  const saved = { window: globalThis.window, document: globalThis.document };
  globalThis.window = { location: { hash } };
  globalThis.document = {
    querySelector: (sel) => (part && sel === '[data-settings-section="username"]'
      ? { scrollIntoView: (opts) => calls.push(['scroll', opts.block]) } : null),
    getElementById: (id) => (change && id === 'cu-edit' ? { click: () => calls.push(['click']) } : null),
  };
  try { return run(calls); } finally {
    globalThis.window = saved.window;
    globalThis.document = saved.document;
  }
}

test('pressed again on the same address, the link scrolls to the row and opens its form', () => {
  const { goToUsernamePart } = loadTsx(SOURCE);
  withPage('#settings/username', {}, (calls) => {
    let prevented = false;
    goToUsernamePart({ preventDefault: () => { prevented = true; } });
    assert.equal(prevented, true);
    assert.deepEqual(calls, [['scroll', 'start'], ['click']]);
  });
});

test('from any other address the link is left to navigate as usual', () => {
  const { goToUsernamePart } = loadTsx(SOURCE);
  for (const [hash, page] of [['#settings', {}], ['#profile', {}], ['#settings/username', { change: false }]]) {
    withPage(hash, page, (calls) => {
      let prevented = false;
      goToUsernamePart({ preventDefault: () => { prevented = true; } });
      assert.equal(prevented, false, hash);
      assert.deepEqual(calls, [], hash);
    });
  }
});
