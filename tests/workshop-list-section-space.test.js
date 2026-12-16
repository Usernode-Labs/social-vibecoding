'use strict';

// A SMALL SPACE ABOVE EACH SECTION AFTER THE FIRST (10 Dec 2026).
//
// In the Workshop's List, Waiting on someone and In progress used to start 2px
// under the last row of the section above, so the sections ran together. Every
// section after the first now stands 10px further down; Needs you, the first
// one, stays flush under the toolbar. All workshop threads draws the same list
// under #ai-board-list on #ai-screen, so both scopes carry the rule.
//
// What this pins, read off app.css's parsed rules:
//  - Each scope has one rule that gives `.ai-lists > .board-card` a 10px top
//    space when it directly follows another `.board-card` (the `+`).
//  - That rule comes after the block's `margin: 0` reset, which would
//    otherwise zero it.
//  - No rule of that scope puts a top margin on the first card or on
//    anything else in `.ai-lists` (the `+` is what keeps Needs you flush).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const postcss = require('postcss');

const ROOT = path.join(__dirname, '..');
const css = fs.readFileSync(path.join(ROOT, 'public/css/app.css'), 'utf8');
// app.css carries a stray top-level `}` that browsers skip and postcss
// refuses; parse around it (as workshop-list-edge-gap.test.js does).
const root = postcss.parse(css.replace('#f87171; } }', '#f87171; }'));

const SCOPES = {
  "the Workshop's List": '#dev-board-list',
  'All workshop threads': '#ai-board-list',
};
const LIST = /\.ai-lists\b/;
const AFTER_A_CARD = /\.ai-lists > \.board-card\.board-card \+ \.board-card\s*$/;
const CARD = /\.ai-lists > \.board-card/;
const TOP = /^(margin-block-start|margin-top|margin)$/;

// Every rule in document order, with the scope selectors it holds.
const all = [];
root.walkRules((rule, index) => {
  all.push({ rule, index, parts: rule.selector.split(',').map((s) => s.trim()) });
});
// A rule counts for a scope when one of its selectors is under that page, in
// the List view of All workshop threads.
const inScope = (entry, id) => entry.parts.some((s) => s.includes(id)
  && /\[data-ws-tab="all"\]/.test(s) && /\[data-ws-view="list"\]/.test(s));
const spaced = (id) => all.find((e) => inScope(e, id) && e.parts.some((s) => AFTER_A_CARD.test(s)));

for (const [where, id] of Object.entries(SCOPES)) {
  test(`${where}: every section after the first gets a 10px top space`, () => {
    const entry = spaced(id);
    assert.ok(entry, 'a rule spaces a card that follows another card');
    const start = entry.rule.nodes.find((n) => n.type === 'decl' && n.prop === 'margin-block-start');
    assert.ok(start, 'the space is set as a top margin');
    assert.equal(start.value.trim(), '10px');
  });

  test(`${where}: the space comes after the block's margin reset`, () => {
    const reset = all.find((e) => inScope(e, id)
      && e.parts.some((s) => /\.board-card\.board-card$/.test(s))
      && e.rule.nodes.some((n) => n.type === 'decl' && n.prop === 'margin' && /^0(px)?$/.test(n.value.trim())));
    assert.ok(reset, 'the sections still reset their margins');
    assert.ok(spaced(id).index > reset.index, 'a rule before the reset would be undone by it');
  });

  test(`${where}: the first card, and anything else in the list, keeps no top margin`, () => {
    for (const entry of all) {
      if (!inScope(entry, id)) continue;
      if (entry.parts.some((s) => AFTER_A_CARD.test(s))) continue;
      // A pseudo-element (the dashed separator above a section) is not the
      // card: its margins do not move the card or space it from above. Split
      // the selector on top-level commas only, since `:is(…, …)` holds one.
      const parts = [];
      let depth = 0; let cur = '';
      for (const ch of entry.rule.selector) {
        if (ch === '(') depth += 1; else if (ch === ')') depth -= 1;
        if (ch === ',' && depth === 0) { parts.push(cur.trim()); cur = ''; } else cur += ch;
      }
      parts.push(cur.trim());
      if (parts.every((s) => /::(before|after)\b/.test(s))) continue;
      if (!entry.parts.some((s) => CARD.test(s))) continue;
      const margin = entry.rule.nodes.filter((n) => n.type === 'decl' && TOP.test(n.prop)
        && !/^0(px|rem|em|%)?$/.test(n.value.trim()));
      assert.equal(margin.length, 0, `${entry.rule.selector} gives the first card a top space`);
    }
  });
}

test('the two scopes read the same figure', () => {
  const value = (id) => spaced(id).rule.nodes.find((n) => n.type === 'decl' && n.prop === 'margin-block-start')?.value.trim();
  assert.deepEqual(Object.values(SCOPES).map(value), ['10px', '10px']);
});
