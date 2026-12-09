'use strict';

// "Make your avatar" (#7525): a person draws their own profile picture, in
// the generated pictures' shapes or as a face, and it is staged like a photo.
//
// The drawing is EXECUTED (tests/lib/render-tsx.js `loadTsx`): the palette is
// the server's, every design draws only plain shapes from fixed tables, the
// same design draws the same picture, and the SVG the canvas uploads is the
// list the preview renders. The dialog is rendered once per mode, and the
// editor's wiring is pinned from source, like the rest of its tests.
//
// Run with: node --test tests/avatar-builder.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { message } = require('./lib/platform-i18n');
const { createElement, loadTsx, renderToHtml } = require('./lib/render-tsx');
const { PALETTE } = require('../src/services/generated-avatar');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

const builder = loadTsx('frontend/src/features/profile/avatar-builder.ts');
const {
  AVATAR_PALETTE, SKIN_TONES, HAIR_COLOURS, HAIR_STYLES, EYES, MOUTHS, PATTERN_COUNT,
  avatarShapes, avatarSvg, designFromSeed, shuffleDesign, patternSeeds, seedOf, reactAttrs,
} = builder;

const SHEET = read('frontend/src/features/profile/profile-edit-sheet.tsx');
const DIALOG = read('frontend/src/features/profile/avatar-builder-dialog.tsx');

/** Every face the lists allow, for the exhaustive checks. */
function everyFace() {
  const out = [];
  for (const hair of HAIR_STYLES) {
    for (const eyes of EYES) {
      for (const mouth of MOUTHS) {
        out.push({
          mode: 'face',
          shapes: { colour: 0, mark: 1, pattern: 1 },
          face: { colour: out.length % 12, skin: out.length % 6, hair, hairColour: out.length % 8, eyes, mouth },
        });
      }
    }
  }
  return out;
}

test('the palette is the generated pictures\' palette, in its order', () => {
  assert.equal(AVATAR_PALETTE.length, PALETTE.length);
  AVATAR_PALETTE.forEach((c, i) => {
    assert.deepEqual({ bg: c.bg, tint: c.tint, shade: c.shade }, { ...PALETTE[i] });
  });
  assert.equal(SKIN_TONES.length, 6);
  assert.equal(HAIR_COLOURS.length, 8);
});

test('a design draws only plain shapes, every colour from the tables', () => {
  const allowed = new Set([
    ...AVATAR_PALETTE.flatMap((c) => [c.bg, c.tint, c.shade]),
    ...SKIN_TONES.map((s) => s.fill),
    ...HAIR_COLOURS.map((h) => h.fill),
    '#1f1b18', 'none',
  ]);
  const designs = [...everyFace()];
  for (let seed = 1; seed < 200; seed += 7) designs.push(designFromSeed(seed));
  for (const design of designs) {
    for (const { el, attrs } of avatarShapes(design)) {
      assert.ok(['rect', 'circle', 'path'].includes(el), el);
      for (const key of ['fill', 'stroke']) {
        if (key in attrs) assert.ok(allowed.has(attrs[key]), `${key} ${attrs[key]}`);
      }
    }
    const svg = avatarSvg(design, 128);
    assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 64 64" width="128" height="128">/);
    assert.doesNotMatch(svg, /<(text|script|image|foreignObject|use)\b/);
    assert.doesNotMatch(svg, /NaN|undefined/);
  }
});

test('the same design draws the same picture, and the seed decides it', () => {
  const a = designFromSeed(seedOf('evan'));
  assert.deepEqual(designFromSeed(seedOf('evan')), a);
  assert.equal(avatarSvg(a), avatarSvg(designFromSeed(seedOf('evan'))));
  assert.notEqual(avatarSvg(a), avatarSvg(designFromSeed(seedOf('mira'))));
  assert.equal(a.mode, 'shapes', 'it opens on Shapes, the look a person already has');
  assert.ok(Number.isInteger(seedOf('x')) && seedOf('x') >= 0);
});

test('a Shapes picture is the generated recipe: background, disc, block, mark', () => {
  const design = { mode: 'shapes', shapes: { colour: 4, mark: 7, pattern: 12345 }, face: designFromSeed(1).face };
  const shapes = avatarShapes(design);
  assert.deepEqual(shapes.map((s) => s.el), ['rect', 'circle', 'rect', 'path']);
  assert.equal(shapes[0].attrs.fill, AVATAR_PALETTE[4].bg);
  assert.equal(shapes[1].attrs.fill, AVATAR_PALETTE[4].tint);
  assert.equal(shapes[2].attrs.fill, AVATAR_PALETTE[4].shade);
  assert.equal(shapes[3].attrs.fill, AVATAR_PALETTE[7].bg);
  // Patterns differ from one another.
  const seeds = patternSeeds(99);
  assert.equal(seeds.length, PATTERN_COUNT);
  const drawn = new Set(seeds.map((pattern) => avatarSvg({ ...design, shapes: { ...design.shapes, pattern } })));
  assert.equal(drawn.size, PATTERN_COUNT);
});

test('Shuffle changes only the mode on screen', () => {
  const start = designFromSeed(3);
  const shapes = shuffleDesign(start, 4);
  assert.deepEqual(shapes.face, start.face);
  assert.notDeepEqual(shapes.shapes, start.shapes);
  const onFace = { ...start, mode: 'face' };
  const face = shuffleDesign(onFace, 5);
  assert.deepEqual(face.shapes, start.shapes);
  assert.equal(face.mode, 'face');
});

test('the preview spells attributes as React does', () => {
  assert.deepEqual(reactAttrs({ 'stroke-width': 1.6, 'stroke-linecap': 'round', fill: 'none' }),
    { strokeWidth: 1.6, strokeLinecap: 'round', fill: 'none' });
});

test('the dialog renders the picture, both modes, Shuffle, Use avatar and Cancel', () => {
  const mod = loadTsx('frontend/src/features/profile/avatar-builder-dialog.tsx');
  const render = (mode) => renderToHtml(createElement(mod.AvatarBuilderDialog, {
    initial: { ...designFromSeed(seedOf('evan')), mode },
    seed: 7,
    onUse: async () => {},
    onCancel: () => {},
  }));
  const shapes = render('shapes');
  assert.match(shapes, />Make your avatar</);
  assert.match(shapes, /Nothing is saved until you press Save\./);
  assert.match(shapes, /<svg[^>]*role="img"[^>]*aria-label="Your avatar"/);
  assert.match(shapes, /id="profile-avatar-shuffle"[^>]*>.*Shuffle</);
  assert.match(shapes, /role="tablist"[^>]*aria-label="Avatar style"/);
  assert.match(shapes, /role="tab" aria-selected="true"[^>]*data-avatar-mode="shapes"/);
  assert.match(shapes, /id="profile-avatar-pattern"[^>]*role="radiogroup"|role="radiogroup"[^>]*id="profile-avatar-pattern"/);
  assert.equal((shapes.match(/aria-label="Pattern \d"/g) || []).length, PATTERN_COUNT);
  assert.match(shapes, /aria-label="Terracotta"/);
  assert.match(shapes, /id="profile-avatar-cancel"[^>]*>Cancel</);
  assert.match(shapes, /id="profile-avatar-use"[^>]*>Use avatar</);
  assert.doesNotMatch(shapes, /profile-avatar-hair/);

  const face = render('face');
  assert.match(face, /role="tab" aria-selected="true"[^>]*data-avatar-mode="face"/);
  for (const word of ['Skin tone', 'Hair', 'Hair colour', 'Eyes', 'Mouth', 'Background', 'Buzz cut', 'Glasses', 'Grin', 'Auburn']) {
    assert.ok(face.includes(`>${word}<`) || face.includes(`aria-label="${word}"`), word);
  }
  assert.equal((face.match(/role="radio" aria-checked="true"/g) || []).length, 6, 'one choice made in each group');
  assert.doesNotMatch(face, /profile-avatar-pattern/);
});

test('it is presented like "Position your photo": a kit modal over an inert editor', () => {
  assert.match(DIALOG, /useSheet\(\{\s*kind: 'modal',\s*hugDesignWidth: true,\s*onClose: onCancel,/);
  assert.match(DIALOG, /aria-labelledby="profile-avatar-builder-title"\s*aria-describedby="profile-avatar-builder-help"/);
  assert.match(DIALOG, /const ROOT_CLASS = '[^']*'/);
  // No markup string reaches the DOM: the preview is React SVG elements.
  assert.doesNotMatch(DIALOG, /dangerouslySetInnerHTML|innerHTML/);

  assert.match(SHEET, /inert=\{cropping \|\| building\}/);
  assert.ok(SHEET.indexOf('<AvatarBuilderDialog') > SHEET.indexOf('id="profile-edit-sheet"'),
    'it renders after the card, as the crop step does');
});

test('Edit profile leads with the picture, then Upload a photo, Make an avatar, Remove photo', () => {
  const group = SHEET.slice(SHEET.indexOf("<Group title={t('profile:edit.photo.group')}>"), SHEET.indexOf('id="profile-edit-photo-error"'));
  const order = ['id="profile-edit-preview"', 'id="profile-edit-photo-note"', 'id="profile-edit-choose"', 'id="profile-edit-make"', 'id="profile-edit-remove"'];
  const at = order.map((id) => group.indexOf(id));
  assert.ok(at.every((i) => i >= 0), at.join());
  assert.deepEqual([...at].sort((a, b) => a - b), at, 'in that order');
  assert.match(group, /<PersonAvatar name=\{username\} src=\{avatarUrl\} size=\{80\}/);
  assert.equal(message('profile:edit.photo.change'), 'Upload a photo');
  assert.equal(message('profile:edit.photo.make'), 'Make an avatar');
  assert.match(message('profile:edit.photo.noteNew'), /not saved yet\. Press Save/);

  // Use avatar stages a PNG the way Use photo stages a positioned photo.
  const use = SHEET.slice(SHEET.indexOf('const onAvatarUse'), SHEET.indexOf('const onSave'));
  assert.match(use, /await avatarPng\(design, Profile\.AVATAR_MAX_PX\)/);
  assert.match(use, /Profile\._stageBlob\(blob\)/);
  assert.match(use, /setShowRemove\(true\)/);
  assert.match(use, /setPhotoError\(t\('profile:avatar\.failed'\)\)/);

  const mod = loadTsx('frontend/src/features/profile/profile-edit-sheet.tsx', {
    stubs: {
      './profile.js': {
        Profile: {
          _user: () => ({ username: 'evan', links: {} }),
          _dismissSheet: () => {}, MAX_DISPLAY_NAME: 40, MAX_BIO: 280, AVATAR_MAX_PX: 512,
        },
      },
    },
  });
  const html = renderToHtml(createElement(mod.ProfileEditSheet, { avatarUrl: null, username: 'evan' }));
  assert.match(html, /id="profile-edit-make"[^>]*>.*Make an avatar</);
  assert.doesNotMatch(html, /profile-avatar-builder/, 'the step is closed until asked for');
});

test('a declared check reads the new Photo group', () => {
  const dapp = JSON.parse(read('dapp.json'));
  const check = dapp.tests.find((t) => t.path === '/?shot=profile-photo#profile');
  assert.match(check.expectSelector, /#profile-edit-make/);
});
