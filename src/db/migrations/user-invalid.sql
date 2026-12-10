-- An account an admin (or a hard bounce) has marked invalid (10 Dec 2026):
-- Homeroom sends it no mail and no phone alerts until it is marked valid
-- again (Admin › Users › Access, POST /api/admin/users/:id/validity). It
-- still signs in and takes part: this only stops messages going out.
--   invalid_at      when it was marked; NULL means valid
--   invalid_by      the admin who marked it; NULL for a hard bounce
--   invalid_reason  why: 'invalid_email' ("Invalid email") or 'other'
--   invalid_note    the admin's own words, kept off staging copies
ALTER TABLE users ADD COLUMN IF NOT EXISTS invalid_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS invalid_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE users ADD COLUMN IF NOT EXISTS invalid_reason VARCHAR(32);
ALTER TABLE users ADD COLUMN IF NOT EXISTS invalid_note VARCHAR(240);
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_invalid_reason_check;
ALTER TABLE users ADD CONSTRAINT users_invalid_reason_check
  CHECK ((invalid_at IS NULL) = (invalid_reason IS NULL)
     AND (invalid_reason IS NULL OR invalid_reason IN ('invalid_email', 'other')));
COMMENT ON COLUMN users.invalid_note IS 'staging:private';
-- The mail door looks an address up among invalid accounts only.
CREATE INDEX IF NOT EXISTS users_invalid_email_idx ON users (lower(email)) WHERE invalid_at IS NOT NULL;
