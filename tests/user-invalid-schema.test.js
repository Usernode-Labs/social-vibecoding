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
