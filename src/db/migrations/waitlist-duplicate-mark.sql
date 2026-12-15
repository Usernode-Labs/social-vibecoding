-- A waitlist signup an admin has marked as a duplicate (15 Dec 2026): the
-- same person joining again with another address. While the mark is on, the
-- signup leaves the Waiting list and its count, cannot be admitted (alone or
-- in a batch), and is listed under Duplicates instead. Removing the mark puts
-- it back. Nothing is deleted and nothing is sent.
--   duplicate_at    when it was marked; NULL means not a duplicate
--   duplicate_by    the admin who marked it; NULL when that account is gone
--   duplicate_note  the admin's own words, kept off staging copies
ALTER TABLE waitlist_signups ADD COLUMN IF NOT EXISTS duplicate_at TIMESTAMPTZ;
ALTER TABLE waitlist_signups ADD COLUMN IF NOT EXISTS duplicate_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE waitlist_signups ADD COLUMN IF NOT EXISTS duplicate_note VARCHAR(240);
COMMENT ON COLUMN waitlist_signups.duplicate_note IS 'staging:private';
-- The Duplicates filter and the Waiting count both look for marked rows only.
CREATE INDEX IF NOT EXISTS waitlist_signups_duplicate_at_idx
  ON waitlist_signups (duplicate_at) WHERE duplicate_at IS NOT NULL;
