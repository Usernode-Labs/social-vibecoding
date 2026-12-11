-- An admin invite link (/welcome/<code>, services/access-links.js) can let in
-- more than one account now: an admin gives it a number of uses and, if they
-- want, a time it ends, for a group that all opens the same link (testers
-- in a recorded user test, say). Each account it lets in counts once.
--   max_uses       how many accounts it lets in; 1, as every link so far
--   uses           how many it has let in; the claim is a guarded UPDATE on
--                  this row, so two sign-ups on the last use cannot both win
--   ends_at        when it stops letting anybody in; NULL means never
--   turned_off_at  when an admin turned it off; NULL means it is on
-- `used_by` and `used_at` stay, as the first account a link let in and when.
ALTER TABLE activation_codes
  ADD COLUMN IF NOT EXISTS max_uses INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS uses INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS ends_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS turned_off_at TIMESTAMPTZ;
UPDATE activation_codes SET uses = 1
  WHERE uses = 0 AND (used_by IS NOT NULL OR used_at IS NOT NULL);
ALTER TABLE activation_codes DROP CONSTRAINT IF EXISTS activation_codes_uses_check;
ALTER TABLE activation_codes ADD CONSTRAINT activation_codes_uses_check
  CHECK (max_uses >= 1 AND uses >= 0 AND uses <= max_uses);

-- Every account a link let in, not only the first. An account removed later
-- leaves the link's count as it was, as `used_at` always has.
CREATE TABLE IF NOT EXISTS activation_code_uses (
  code_id INTEGER NOT NULL REFERENCES activation_codes(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  used_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (code_id, user_id)
);
CREATE INDEX IF NOT EXISTS activation_code_uses_user_idx ON activation_code_uses (user_id);
COMMENT ON TABLE activation_code_uses IS 'staging:private';
INSERT INTO activation_code_uses (code_id, user_id, used_at)
  SELECT id, used_by, COALESCE(used_at, created_at, NOW())
    FROM activation_codes WHERE used_by IS NOT NULL
  ON CONFLICT DO NOTHING;
