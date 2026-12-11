// A profile's banner (#7367): one of a fixed set of Homeroom's own bands,
// picked in Edit profile, stored as one short key and drawn in CSS.
//
//   1. The server's list and the picker's list are the same list.
//   2. A save takes only a key of the set; the default is stored as NULL.
//   3. Every key has a name in the catalog and a band in app.css, under
//      one veil that dims it in the dark.
//   4. The profile payloads carry the key, and the three places draw it.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (...parts) => fs.readFileSync(path.join(__dirname, '..', ...parts), 'utf8');
const { PROFILE_BANNERS, DEFAULT_PROFILE_BANNER, bannerKey, parseBanner } = require('../src/services/profile-banners');
const { parseProfileFields, shapeProfile } = require('../src/routes/profile');

test('the picker offers the list a save is checked against', () => {
  const client = read('frontend', 'src', 'features', 'profile', 'banners.ts');
  const listed = client.match(/PROFILE_BANNERS = \[([^\]]+)\] as const/);
  assert.ok(listed, 'banners.ts declares the list');
  assert.deepEqual(listed[1].split(',').map((s) => s.trim().replace(/'/g, '')), [...PROFILE_BANNERS]);
  assert.equal(DEFAULT_PROFILE_BANNER, 'sky', 'the default is the sky every profile had');
});

test('a save takes a key of the set and nothing else', () => {
  assert.deepEqual(parseBanner('dawn'), { column: 'dawn' });
  for (const cleared of [null, '', 'sky']) assert.deepEqual(parseBanner(cleared), { column: null });
  for (const bad of ['Dawn', 'url(x)', 'https://example.com/a.png', 7, {}, ['dawn']]) {
    assert.deepEqual(parseBanner(bad), { error: true });
  }
  assert.deepEqual(parseProfileFields({ banner: 'meadow' }).fields, { profile_banner: 'meadow' });
  assert.deepEqual(parseProfileFields({ banner: 'sky' }).fields, { profile_banner: null });
  const refused = parseProfileFields({ displayName: 'Ada', banner: 'nope' });
  assert.ok(refused.details.banner, 'an unknown banner rejects the request');
  assert.deepEqual(parseProfileFields({ displayName: 'Ada' }).fields, { display_name: 'Ada' }, 'an unsent banner is left alone');
});

test('a profile reads as one of the set, whatever is stored', () => {
  assert.equal(bannerKey(null), 'sky');
  assert.equal(bannerKey('retired-band'), 'sky');
  assert.equal(shapeProfile({ profile_banner: 'sea' }, {}, 7).banner, 'sea');
  assert.equal(shapeProfile({}, {}, 7).banner, 'sky');
  assert.match(read('src', 'db', 'migrations', 'user-profile-banner.sql'), /ALTER TABLE users ADD COLUMN IF NOT EXISTS profile_banner TEXT;/);
  for (const route of ['profile.js', 'profiles.js', 'auth.js']) {
    assert.match(read('src', 'routes', route), /u\.profile_banner/, `${route} reads the column`);
  }
  const profiles = read('src', 'routes', 'profiles.js');
  assert.match(profiles, /banner: bannerKey\(row\.profile_banner\)/, 'a visitor is told the banner');
  assert.match(profiles, /bio: null, profile_banner: null \}/, 'the limited card says nothing the person chose');
});

test('every banner has a name and a band, dimmed in the dark', () => {
  const catalog = JSON.parse(read('frontend', 'locales', 'en', 'profile.json'));
  const css = read('public', 'css', 'app.css');
  const sheet = read('frontend', 'src', 'features', 'profile', 'profile-edit-sheet.tsx');
  for (const key of PROFILE_BANNERS) {
    assert.ok(catalog[`edit.banner.${key}`]?.text, `${key} has a name`);
    assert.ok(sheet.includes(`translate('profile:edit.banner.${key}')`), `${key}'s name is read`);
    assert.ok(css.includes(`[data-profile-banner="${key}"]`), `${key} is drawn`);
    if (key === 'sky') continue;
    assert.match(css, new RegExp(`--ed-band-${key}: linear-gradient`), `${key} has its wash`);
  }
  // One veil over every band: nothing by day, the night's tint in the dark,
  // so a band is never a light source there.
  assert.equal((css.match(/--ed-band-veil: linear-gradient/g) || []).length, 2, 'the veil has a light and a dark value');
  assert.match(css, /\.profile-banner-band \{[^}]*background: var\(--ed-band-veil\), var\(--profile-band\);/);
});

test('the picker, your page and the public card carry the key', () => {
  const sheet = read('frontend', 'src', 'features', 'profile', 'profile-edit-sheet.tsx');
  assert.match(sheet, /id="profile-edit-banner"[\s\S]*aria-pressed=\{banner === key\}[\s\S]*data-profile-banner=\{key\}/);
  assert.match(sheet, /\|\| banner !== savedBanner/, 'a new pick makes Save available');
  assert.match(sheet, /displayName: cleaned, bio, banner,/, 'and Save sends it');
  assert.match(read('frontend', 'src', 'features', 'profile', 'profile.js'), /JSON\.stringify\(\{ displayName, bio, banner \}\)/);
  assert.match(read('frontend', 'src', 'features', 'profile', 'profile-view.tsx'), /id="profile-identity-card"[\s\S]{0,400}data-profile-banner=/);
  assert.match(read('frontend', 'src', 'features', 'profile', 'public-profile-card.tsx'), /className="profile-banner-band" data-profile-banner=\{bannerKey\(profile\.banner\)\}/);
  const css = read('public', 'css', 'app.css');
  assert.match(css, /#profile-root:has\(#profile-identity-card\[data-profile-banner\]\) \{ background-image: var\(--ed-page-veil\), none, var\(--profile-band\); \}/);
});
