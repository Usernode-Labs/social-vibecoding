'use strict';
// Users can be marked invalid (10 Dec 2026): the columns. An admin marks an
// account invalid with a reason ("Invalid email" first) and Homeroom sends it
// no mail and no phone alerts until it is marked valid again.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const dir = path.join(__dirname, '..', 'src', 'db', 'migrations');

test('user-invalid adds who, when, why and a private note, and is in the history', () => {
  const file = path.join(dir, 'user-invalid.sql');
  assert.ok(fs.existsSync(file), 'src/db/migrations/user-invalid.sql');
  const sql = fs.readFileSync(file, 'utf8');
  for (const col of ['invalid_at TIMESTAMPTZ', 'invalid_by INTEGER REFERENCES users(id) ON DELETE SET NULL', 'invalid_reason VARCHAR(32)', 'invalid_note VARCHAR(240)']) {
    assert.ok(sql.includes(`ADD COLUMN IF NOT EXISTS ${col}`), col);
  }
  assert.match(sql, /invalid_reason IN \('invalid_email', 'other'\)/);
  assert.match(sql, /\(invalid_at IS NULL\) = \(invalid_reason IS NULL\)/, 'a reason exactly when marked');
  assert.match(sql, /COMMENT ON COLUMN users\.invalid_note IS 'staging:private'/);
  assert.match(sql, /CREATE INDEX IF NOT EXISTS users_invalid_email_idx ON users \(lower\(email\)\) WHERE invalid_at IS NOT NULL/);
  assert.doesNotMatch(sql, /\bBEGIN\b|\bCOMMIT\b|CONCURRENTLY/);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  const ids = JSON.stringify(manifest);
  assert.ok(ids.includes('"user-invalid"'), 'recorded in manifest.json');
});

test('user-invalid-duplicate-account adds Duplicate account to the reason check, leaving the original alone', () => {
  const file = path.join(dir, 'user-invalid-duplicate-account.sql');
  assert.ok(fs.existsSync(file), 'src/db/migrations/user-invalid-duplicate-account.sql');
  const sql = fs.readFileSync(file, 'utf8');
  assert.match(sql, /DROP CONSTRAINT IF EXISTS users_invalid_reason_check/);
  assert.match(sql, /invalid_reason IN \('invalid_email', 'duplicate_account', 'other'\)/);
  assert.match(sql, /\(invalid_at IS NULL\) = \(invalid_reason IS NULL\)/, 'a reason exactly when marked');
  assert.doesNotMatch(sql, /\bBEGIN\b|\bCOMMIT\b|CONCURRENTLY/);
  // The original migration keeps its own two values: this one re-states the
  // check, it does not edit history.
  assert.match(fs.readFileSync(path.join(dir, 'user-invalid.sql'), 'utf8'),
    /invalid_reason IN \('invalid_email', 'other'\)/);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  assert.ok(JSON.stringify(manifest).includes('"user-invalid-duplicate-account"'), 'recorded in manifest.json');
});

test('waitlist-duplicate-mark adds the mark, its note and an index for the filter', () => {
  const file = path.join(dir, 'waitlist-duplicate-mark.sql');
  assert.ok(fs.existsSync(file), 'src/db/migrations/waitlist-duplicate-mark.sql');
  const sql = fs.readFileSync(file, 'utf8');
  for (const col of [
    'duplicate_at TIMESTAMPTZ',
    'duplicate_by INTEGER REFERENCES users(id) ON DELETE SET NULL',
    'duplicate_note VARCHAR(240)',
  ]) {
    assert.ok(sql.includes(`ADD COLUMN IF NOT EXISTS ${col}`), col);
  }
  assert.match(sql, /COMMENT ON COLUMN waitlist_signups\.duplicate_note IS 'staging:private'/);
  assert.match(sql, /CREATE INDEX IF NOT EXISTS waitlist_signups_duplicate_at_idx[\s\S]*WHERE duplicate_at IS NOT NULL/);
  assert.doesNotMatch(sql, /\bBEGIN\b|\bCOMMIT\b|CONCURRENTLY/);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  assert.ok(JSON.stringify(manifest).includes('"waitlist-duplicate-mark"'), 'recorded in manifest.json');
});
