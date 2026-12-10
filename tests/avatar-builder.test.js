'use strict';

// "Make your avatar" (#7525): a person picks one of Homeroom's illustrated
// portraits and a brand colour for it, and the picture is staged like a photo.
//
// The module is EXECUTED (tests/lib/render-tsx.js `loadTsx`): every portrait
// it can name ships, in both sizes; the same seed opens on the same design;
// Shuffle always moves. The dialog is rendered, and the editor's wiring is
// pinned from source, like the rest of its tests.
//
// Run with: node --test tests/avatar-builder.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { message } = require('./lib/platform-i18n');
const { createElement, loadTsx, renderToHtml } = require('./lib/render-tsx');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const builder = loadTsx('frontend/src/features/profile/avatar-builder.ts');
const {
  PORTRAIT_COUNT, BACKGROUNDS, portraitSrc, backgroundFill, designFromSeed, shuffleDesign, isDesign, seedOf,
} = builder;

const SHEET = read('frontend/src/features/profile/profile-edit-sheet.tsx');
const DIALOG = read('frontend/src/features/profile/avatar-builder-dialog.tsx');
const DRAWING = read('frontend/src/features/profile/avatar-builder.ts');

/** A WebP file's canvas size, from its VP8X / VP8 / VP8L header. */
function webpSize(buf) {
  assert.equal(buf.toString('ascii', 0, 4), 'RIFF');
  assert.equal(buf.toString('ascii', 8, 12), 'WEBP');
  const chunk = buf.toString('ascii', 12, 16);
  if (chunk === 'VP8X') return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3), alpha: !!(buf[20] & 0x10) };
  if (chunk === 'VP8L') {
    const b = buf.readUInt32LE(21);
    return { width: 1 + (b & 0x3fff), height: 1 + ((b >> 14) & 0x3fff), alpha: !!((b >> 28) & 1) };
  }
  return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff, alpha: false };
}

test('every portrait ships twice: a 128 px one for the grid and a 512 px cut-out', () => {
  assert.equal(PORTRAIT_COUNT, 70);
  const shipped = fs.readdirSync(path.join(ROOT, 'public/brand/avatars')).filter((f) => f.endsWith('.webp')).sort();
  const expected = [];
  for (let n = 1; n <= PORTRAIT_COUNT; n++) {
    for (const size of ['thumb', 'full']) expected.push(path.basename(portraitSrc(n, size)));
  }
  assert.deepEqual(shipped, expected.sort(), 'exactly the files the module can name');
  let thumbs = 0;
  for (let n = 1; n <= PORTRAIT_COUNT; n++) {
    const full = fs.readFileSync(path.join(ROOT, 'public', portraitSrc(n, 'full')));
    const thumb = fs.readFileSync(path.join(ROOT, 'public', portraitSrc(n, 'thumb')));
    assert.deepEqual(webpSize(full), { width: 512, height: 512, alpha: true }, `p${n} full`);
    assert.deepEqual(webpSize(thumb), { width: 128, height: 128, alpha: true }, `p${n} thumb`);
    assert.ok(full.length < 60 * 1024, `p${n} full is ${full.length} bytes`);
    thumbs += thumb.length;
  }
  // Opening the picker loads every thumbnail: keep that one download small.
  assert.ok(thumbs < 600 * 1024, `the grid weighs ${thumbs} bytes`);
  assert.equal(portraitSrc(7, 'thumb'), '/brand/avatars/p07-128.webp');
  assert.equal(portraitSrc(70, 'full'), '/brand/avatars/p70.webp');
  assert.match(read('public/brand/avatars/README.md'), /70 portraits/);
});

test('the grounds are the brand colours, and an unknown one falls back to blue', () => {
  assert.deepEqual(BACKGROUNDS.map((b) => b.id), ['blue', 'yellow', 'green', 'cream', 'terracotta']);
  for (const b of BACKGROUNDS) assert.match(b.fill, /^#[0-9a-f]{6}$/);
  assert.equal(backgroundFill('nope'), BACKGROUNDS[0].fill);
});

test('the same username opens on the same design, and every seed names a real one', () => {
  assert.deepEqual(designFromSeed(seedOf('evan')), designFromSeed(seedOf('evan')));
  assert.notDeepEqual(designFromSeed(seedOf('evan')), designFromSeed(seedOf('mira')));
  const seen = new Set();
  for (let seed = 0; seed < 2000; seed += 3) {
    const d = designFromSeed(seed);
    assert.ok(isDesign(d), JSON.stringify(d));
    seen.add(d.portrait);
  }
  assert.equal(seen.size, PORTRAIT_COUNT, 'every portrait can come up');
  assert.ok(Number.isInteger(seedOf('x')) && seedOf('x') >= 0);
  assert.equal(isDesign({ portrait: 0, background: 'blue' }), false);
  assert.equal(isDesign({ portrait: 71, background: 'blue' }), false);
  assert.equal(isDesign({ portrait: 3, background: 'pink' }), false);
});

test('Shuffle always shows another person on another colour', () => {
  for (let seed = 1; seed < 400; seed++) {
    const start = designFromSeed(seed * 31);
    const next = shuffleDesign(start, seed);
    assert.ok(isDesign(next));
    assert.notEqual(next.portrait, start.portrait);
    assert.notEqual(next.background, start.background);
  }
});

test('the PNG is the full portrait over a square of its ground, at the size asked for', () => {
  const png = DRAWING.slice(DRAWING.indexOf('export async function avatarPng'));
  assert.match(png, /img\.src = portraitSrc\(design\.portrait, 'full'\)/);
  assert.match(png, /await img\.decode\(\)/);
  assert.ok(png.indexOf('fillRect(0, 0, size, size)') < png.indexOf('drawImage(img, 0, 0, size, size)'), 'ground first, then the person');
  assert.match(png, /toBlob\([^]*'image\/png'\)/);
});

test('the dialog renders the picture, Shuffle, the colours, all 70 people, Use avatar and Cancel', () => {
  const mod = loadTsx('frontend/src/features/profile/avatar-builder-dialog.tsx');
  const html = renderToHtml(createElement(mod.AvatarBuilderDialog, {
    initial: { portrait: 12, background: 'yellow' },
    seed: 7,
    onUse: async () => {},
    onCancel: () => {},
  }));
  assert.match(html, />Make your avatar</);
  assert.match(html, /Pick a person and a colour/);
  assert.match(html, /role="img" aria-label="Your avatar"/);
  assert.match(html, /src="\/brand\/avatars\/p12\.webp"/, 'the preview shows the full-size portrait');
  assert.match(html, /id="profile-avatar-shuffle"[^>]*>.*Shuffle</);
  for (const name of ['Blue', 'Yellow', 'Green', 'Cream', 'Terracotta']) assert.match(html, new RegExp(`aria-label="${name}"`));
  assert.equal((html.match(/aria-label="Person \d+"/g) || []).length, PORTRAIT_COUNT);
  assert.equal((html.match(/loading="lazy"/g) || []).length, PORTRAIT_COUNT, 'the grid loads as it scrolls');
  assert.equal((html.match(/src="\/brand\/avatars\/p\d\d-128\.webp"/g) || []).length, PORTRAIT_COUNT);
  assert.equal((html.match(/role="radio" aria-checked="true"/g) || []).length, 2, 'one colour and one person chosen');
  assert.match(html, /role="radio" aria-checked="true"[^>]*aria-label="Person 12"|aria-label="Person 12"[^>]*aria-checked="true"/);
  assert.match(html, /id="profile-avatar-cancel"[^>]*>Cancel</);
  assert.match(html, /id="profile-avatar-use"[^>]*>Use avatar</);
  assert.doesNotMatch(html, /profile-avatar-(hair|pattern|face|shapes)/, 'the drawn faces are gone');
  assert.doesNotMatch(html, /<svg[^>]*aria-label="Your avatar"/, 'the preview is the portrait, not a drawing');
});

test('it is presented like "Position your photo": a kit modal over an inert editor', () => {
  assert.match(DIALOG, /useSheet\(\{\s*kind: 'modal',\s*hugDesignWidth: true,\s*onClose: onCancel,/);
  assert.match(DIALOG, /aria-labelledby="profile-avatar-builder-title"\s*aria-describedby="profile-avatar-builder-help"/);
  assert.match(DIALOG, /const ROOT_CLASS = '[^']*'/);
  // No markup string reaches the DOM.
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
