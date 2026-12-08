'use strict';

// The avatar creator's drawing (request #7525): a style in, an SVG out.
//
// The arithmetic is EXECUTED (tests/lib/render-tsx.js `loadTsx`). What is
// pinned here is what the browser rasterises and uploads: every choice draws,
// the drawing carries only shapes and fixed colours (never text or input), the
// same style yields the same bytes, an unknown stored id falls back instead of
// breaking the step, and the client's ids are the server's — the server stores
// only ids, so a list that drifts is a face nobody can reopen.
//
// Run with: node --test tests/avatar-builder.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadTsx } = require('./lib/render-tsx');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

const builder = loadTsx('frontend/src/features/profile/avatar-builder.ts');
const {
  AVATAR_PARTS, DEFAULT_STYLE, BACKGROUND_FILLS, normaliseStyle, avatarSvg,
} = builder;

const server = require('../src/services/avatar-style');
const generated = require('../src/services/generated-avatar');

const ALLOWED_ELEMENTS = new Set(['svg', 'rect', 'circle', 'ellipse', 'path']);

function elementsOf(svg) {
  return [...svg.matchAll(/<([a-z]+)[\s/>]/g)].map((m) => m[1]);
}

test('the client and the server keep the same parts, options and order', () => {
  assert.deepEqual(AVATAR_PARTS.map((entry) => entry.part), Object.keys(server.PARTS));
  for (const { part, options } of AVATAR_PARTS) {
    assert.deepEqual([...options], [...server.PARTS[part]], `${part} ids`);
    assert.ok(options.includes(DEFAULT_STYLE[part]), `${part}'s default is one of its ids`);
  }
});

test('the backgrounds are the first eight colours of the generated picture', () => {
  const expected = generated.PALETTE.slice(0, 8).map((entry) => entry.bg);
  assert.deepEqual(Object.values(BACKGROUND_FILLS), expected);
  assert.equal(Object.keys(BACKGROUND_FILLS).length, server.PARTS.background.length);
});

test('every choice draws, and draws only shapes', () => {
  for (const { part, options } of AVATAR_PARTS) {
    for (const option of options) {
      const style = { ...DEFAULT_STYLE, [part]: option };
      const svg = avatarSvg(style);
      assert.ok(svg.startsWith('<svg '), `${part}=${option} is an svg`);
      assert.ok(svg.endsWith('</svg>'));
      for (const element of elementsOf(svg)) {
        assert.ok(ALLOWED_ELEMENTS.has(element), `${part}=${option} drew <${element}>`);
      }
      // No text node, and no character a viewer could have typed.
      assert.ok(!/>[^<]*[A-Za-z0-9 ][^<]*</.test(svg.replace(/^<svg[^>]*>/, '')), `${part}=${option} carries no text`);
    }
  }
});

test('every combination draws, and each part changes the picture', () => {
  // A spread of full styles rather than all 27,648: each part takes every one
  // of its values while the others are the default, then a few of all six.
  const seen = new Map();
  for (const { part, options } of AVATAR_PARTS) {
    for (const option of options) {
      const svg = avatarSvg({ ...DEFAULT_STYLE, [part]: option });
      const previous = seen.get(part);
      const key = `${part}=${option}`;
      if (previous) assert.notEqual(previous.svg, svg, `${key} differs from the other choices`);
      seen.set(part, { svg, key });
      for (const element of elementsOf(svg)) assert.ok(ALLOWED_ELEMENTS.has(element), key);
    }
  }
  const combos = [
    { hair: 'curly', hairColour: 'pink', skin: 'tone1', eyes: 'glasses', mouth: 'grin', background: 'rose' },
    { hair: 'bun', hairColour: 'grey', skin: 'tone6', eyes: 'sleepy', mouth: 'calm', background: 'moss' },
    { hair: 'none', hairColour: 'blue', skin: 'tone4', eyes: 'happy', mouth: 'smile', background: 'ochre' },
  ];
  for (const combo of combos) {
    const svg = avatarSvg(combo);
    assert.deepEqual([...new Set(elementsOf(svg))].sort(),
      ['circle', 'path', 'rect', 'svg'], `${JSON.stringify(combo)} draws head, top and face`);
  }
});

test('the same style yields the same drawing, and the size is the only other input', () => {
  assert.equal(avatarSvg(DEFAULT_STYLE), avatarSvg({ ...DEFAULT_STYLE }));
  const big = avatarSvg(DEFAULT_STYLE, 256);
  assert.ok(big.includes('width="256" height="256"'));
  assert.equal(big, avatarSvg(DEFAULT_STYLE, 256));
});

test('an older or damaged stored style still opens on a face', () => {
  assert.deepEqual(normaliseStyle(null), { ...DEFAULT_STYLE });
  assert.deepEqual(normaliseStyle('nonsense'), { ...DEFAULT_STYLE });
  assert.deepEqual(normaliseStyle([]), { ...DEFAULT_STYLE });
  assert.deepEqual(
    normaliseStyle({ hair: 'mohawk', hairColour: 'brown', extra: 'x', background: 12 }),
    { ...DEFAULT_STYLE },
    'an unknown value is the default and an unknown key is dropped',
  );
  const kept = normaliseStyle({ hair: 'curly', hairColour: 'pink', skin: 'tone1', eyes: 'glasses', mouth: 'grin', background: 'rose' });
  assert.deepEqual(kept, { hair: 'curly', hairColour: 'pink', skin: 'tone1', eyes: 'glasses', mouth: 'grin', background: 'rose' });
  assert.deepEqual(Object.keys(normaliseStyle(kept)), Object.keys(DEFAULT_STYLE), 'only the six parts are kept');
  assert.equal(avatarSvg({ hair: 'mohawk' }), avatarSvg(DEFAULT_STYLE), 'an unknown id draws the default face');
});

test('the drawn face is rasterised through an image and a canvas', () => {
  // The browser half: the SVG becomes a Blob URL, is drawn on a square
  // canvas, and the object URL is released either way.
  const source = read('frontend/src/features/profile/avatar-builder.ts');
  assert.match(source, /export async function avatarPng/);
  assert.match(source, /URL\.createObjectURL\(new Blob\(\[svg\], \{ type: 'image\/svg\+xml' \}\)\)/);
  assert.match(source, /canvas\.toBlob\(resolve, 'image\/png'\)/);
  assert.match(source, /finally \{\s*URL\.revokeObjectURL\(url\);/);
});
