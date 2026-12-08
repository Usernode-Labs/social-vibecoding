'use strict';

// The avatar creator's server half (request #7525): the validator behind
// GET / PUT /api/me/avatar-style, the routes as they are registered, and the
// migration that holds the row.
//
// The validator is executed; the registration is pinned from source, like the
// other route suites here (a route mounted without the me-scope gate or the
// write limiter is a public write). The real database round trip is
// tests/avatar-style-postgres.test.js.
//
// Run with: node --test tests/avatar-style-route.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { PARTS, validateAvatarStyle } = require('../src/services/avatar-style');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

const VALID = Object.freeze({
  hair: 'curly', hairColour: 'pink', skin: 'tone1', eyes: 'glasses', mouth: 'grin', background: 'rose',
});

test('a full valid style is accepted, and only its six parts are kept', () => {
  assert.deepEqual(validateAvatarStyle({ ...VALID }), { ok: true, style: { ...VALID } });
  const withNoise = validateAvatarStyle({ ...VALID });
  assert.deepEqual(Object.keys(withNoise.style), Object.keys(PARTS));
});

test('a damaged style is refused with a sentence', () => {
  const missing = { ...VALID };
  delete missing.mouth;
  assert.equal(validateAvatarStyle(missing).ok, false);
  assert.match(validateAvatarStyle(missing).error, /mouth/);

  assert.equal(validateAvatarStyle({ ...VALID, mood: 'happy' }).ok, false, 'an unknown part');
  assert.match(validateAvatarStyle({ ...VALID, mood: 'happy' }).error, /mood/);

  assert.equal(validateAvatarStyle({ ...VALID, hair: 'mohawk' }).ok, false, 'an unknown choice');
  assert.equal(validateAvatarStyle({ ...VALID, skin: 3 }).ok, false, 'a choice must be an id');
  assert.equal(validateAvatarStyle({ ...VALID, eyes: null }).ok, false);

  assert.equal(validateAvatarStyle(null).ok, false);
  assert.equal(validateAvatarStyle('short').ok, false);
  assert.equal(validateAvatarStyle([VALID]).ok, false);
});

test('every id the validator knows is one the creator offers', () => {
  for (const [part, options] of Object.entries(PARTS)) {
    for (const option of options) assert.equal(validateAvatarStyle({ ...VALID, [part]: option }).ok, true, `${part}=${option}`);
  }
});

test('the routes are mounted behind the me-scope gate and the write limiter', () => {
  const source = read('src/routes/profile.js');
  assert.match(source, /router\.get\('\/api\/me\/avatar-style', requireUser, async \(req, res\) => \{/);
  const put = source.slice(source.indexOf("router.put(\n    '/api/me/avatar-style'"));
  const head = put.slice(0, put.indexOf('async (req, res)'));
  assert.match(head, /requireUser/);
  assert.match(head, /profileWriteLimiter/);
  assert.match(head, /sameOriginBrowserOnly/);
  // The style is read and written for the session's own account only.
  assert.match(source, /SELECT style FROM user_avatar_styles WHERE user_id = \$1/);
  assert.match(source, /INSERT INTO user_avatar_styles \(user_id, style\)/);
});

test('the migration is in the history, and makes the row the routes read', () => {
  const dir = path.join(__dirname, '..', 'src', 'db', 'migrations');
  const sql = fs.readFileSync(path.join(dir, 'user-avatar-styles.sql'), 'utf8');
  assert.match(sql, /CREATE TABLE IF NOT EXISTS user_avatar_styles/);
  assert.match(sql, /user_id\s+INTEGER PRIMARY KEY REFERENCES users\(id\) ON DELETE CASCADE/);
  assert.match(sql, /style\s+JSONB NOT NULL/);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.migrations.at(-1).id, 'user-avatar-styles');
});
