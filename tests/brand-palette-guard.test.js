// test:changed: when frontend/src/ frontend/@/ public/css/app.css (the shell's colour literals, against the brand palette; scripts/brand-palette.js)
'use strict';

// docs/agents/brand.md: a new colour in the shell is a brand colour. The
// scanner and the reasons for each choice are in scripts/brand-palette.js;
// this file only holds the rule.

const test = require('node:test');
const assert = require('node:assert/strict');
const { PALETTE, scan, readBaseline, isPalette, normalise, stripComments } = require('../scripts/brand-palette');

test('no colour literal outside the brand palette arrives in the shell', () => {
  const baseline = readBaseline();
  const added = [];
  for (const [hex, files] of scan()) {
    if (isPalette(hex) || baseline.has(hex)) continue;
    added.push(`#${hex} in ${[...files].join(', ')}`);
  }
  assert.deepEqual(added, [],
    'New colours outside the brand palette (docs/agents/brand.md). Use a palette '
    + 'colour or an existing token. If a new colour is truly needed, run '
    + '`node scripts/brand-palette.js --write` and say why in the change:\n  '
    + added.join('\n  '));
});

test('the palette is the one docs/agents/brand.md publishes', () => {
  const doc = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'docs', 'agents', 'brand.md'), 'utf8');
  for (const hex of PALETTE) assert.match(doc, new RegExp(`#${hex}`, 'i'), `brand.md names #${hex}`);
});

test('the scanner reads colours, not issue numbers in comments', () => {
  const text = stripComments('/* #7181 */ a { color: #FFF; } // see #6420\nconst u = "https://x.test/#abc";');
  assert.doesNotMatch(text, /7181|6420/);
  assert.match(text, /#FFF/);
  assert.equal(normalise('FfF'), 'ffffff');
  assert.equal(normalise('abcd'), 'aabbccdd');
  assert.ok(isPalette('ffee6f80'), 'a palette colour with alpha is still the palette');
});
