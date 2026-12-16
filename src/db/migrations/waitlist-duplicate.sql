-- A waitlist signup an admin has marked as a duplicate: the same person
-- waiting under another address (Admin › Waitlist, POST
-- /api/v4/admin/waitlist/mark-duplicate, services/waitlist.js
-- setDuplicate). While it is marked the row is not counted or listed as
-- waiting and cannot be admitted. Nothing is deleted and the person is not
-- told; taking the mark off puts the row back where it stood.
--   duplicate_at    when it was marked; NULL means not a duplicate
--   duplicate_by    the admin who marked it
--   duplicate_note  the admin's own words, kept off staging copies
ALTER TABLE waitlist_signups ADD COLUMN IF NOT EXISTS duplicate_at TIMESTAMPTZ;
ALTER TABLE waitlist_signups ADD COLUMN IF NOT EXISTS duplicate_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE waitlist_signups ADD COLUMN IF NOT EXISTS duplicate_note VARCHAR(240);
COMMENT ON COLUMN waitlist_signups.duplicate_note IS 'staging:private';
