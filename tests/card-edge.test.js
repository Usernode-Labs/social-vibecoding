'use strict';

// A card's edge on a page: one hairline and a short lift (4 Dec 2026).
//
// A white card on the cream page was separated from it by a hairline at 8% of
// the ink and nothing else, and read as part of the page. The hairline is
// darker now and a top-level card takes a short lift under it. A box inside a
// card takes the hairline alone: a second lift inside a lifted card reads as
// dirt. These pin the values and the split, where they live.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'app.css'), 'utf8');
const shared = css.slice(css.indexOf('/* ── ONE LOOK · SHARED PARTS ── */'), css.indexOf('/* ── END ONE LOOK · SHARED PARTS ── */'));
const light = shared.slice(shared.indexOf('html:root {'), shared.indexOf('html:root.dark {'));
const dark = shared.slice(shared.indexOf('html:root.dark {'));

test('the card hairline and the lift, in light and in dark', () => {
  assert.match(light, /--one-hair: rgb\(18 26 14 \/ 0\.14\);/);
  assert.match(light, /--one-hair-on: rgb\(18 26 14 \/ 0\.24\);/);
  assert.match(light, /--one-lift: 0 1px 2px rgb\(24 39 75 \/ 0\.08\), 0 8px 20px -8px rgb\(24 39 75 \/ 0\.18\);/);
  assert.match(dark, /--one-hair: rgb\(255 254 234 \/ 0\.20\);/);
  assert.match(dark, /--one-hair-on: rgb\(255 254 234 \/ 0\.32\);/);
  assert.match(dark, /--one-lift: 0 1px 2px rgb\(0 0 0 \/ 0\.6\), 0 10px 24px -8px rgb\(0 0 0 \/ 0\.7\);/);
});

test('a top-level card is the hairline and the lift, declared once', () => {
  assert.match(light, /--one-card-edge: inset 0 0 0 1px var\(--one-hair\), var\(--one-lift\);/);
  assert.strictEqual(css.match(/--one-card-edge:/g).length, 1, 'dark changes the two values, not the edge');
  // The kit's cards (`.wip-card`, a session's sheet) reach the same lift through their own token.
  assert.match(css, /--wip-card-shadow: var\(--one-lift, 0 0 transparent\);/);
  assert.match(css, /--wip-card-line: rgb\(0 0 0 \/ 0\.14\);/);
  assert.match(css, /--wip-card-line: rgb\(255 254 234 \/ 0\.2\);/);
});

test('the cards on a page take the edge: the hub, Messages, a request, Home and Communities', () => {
  for (const selector of [
    'html:root :is(#dev-workshop, [data-discussion-host]) .dev-ws-hub-discussion {',
    'html:root #dev-workshop .dev-ws[data-ws-tab="status"] > .dev-ws-tabbody [data-ws-hub-for-you] > .dev-ws-foryou > * {',
    'html:root :is(#ai-screen, #dev-board-list) .ai-lists > :is([data-ai-search-empty], [data-ai-search-failed]) {',
    'html:root #dev-topic-thread#dev-topic-thread .dev-request:has(.dev-thread-card) :is(#gc-thread-head, #gc-thread-rail, #gc-thread-messages) {',
  ]) {
    const at = css.indexOf(selector);
    assert.ok(at > 0, selector);
    assert.match(css.slice(at, css.indexOf('}', at)), /box-shadow: var\(--one-card-edge\);/, selector);
  }
  assert.match(css, /html:root #messages-screen \.messages-list-pane \.ui-glist \{ box-shadow: var\(--one-card-edge\); \}/);
  assert.match(css, /--cm-edge: var\(--one-card-edge\);\n  --cm-edge-on: inset 0 0 0 1px var\(--one-hair-on\), var\(--one-lift\);/);
});

test('a box inside a card takes the hairline alone', () => {
  const nav = css.indexOf('html:root #settings-nav-desktop .ui-card {');
  assert.match(css.slice(nav, css.indexOf('}', nav)), /box-shadow: inset 0 0 0 1px var\(--one-hair\);/, 'a nav group inside Settings’ sidebar card');
  const pic = css.indexOf('.ai-lists [data-ai-line] > .ai-row-pic {');
  assert.match(css.slice(pic, css.indexOf('}', pic)), /box-shadow: inset 0 0 0 1px var\(--one-hair\);/, 'a row’s picture');
});

test('a card under the pointer keeps its lift and deepens its hairline', () => {
  assert.match(css, /> \.dev-ws-foryou > :hover \{ box-shadow: inset 0 0 0 1px var\(--one-hair-on\), var\(--one-lift\); \}/);
  assert.match(css, /--wip-card-line-hover: color-mix\(in srgb, var\(--wip-ink\) 24%, transparent\);/);
});
